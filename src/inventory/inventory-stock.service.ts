import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { InventoryAllocationService, lockItemRows } from './inventory-allocation.service';
import { PrismaClient, ComponentCategory, InventoryEventType, UserRole, InventoryEventSource } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { findArchivedMatch, findItemNameClash } from './item-name-clash.util';

/**
 * What to do when a delivery is for an ARCHIVED item (owner, 27 Oct): ask
 * first (the default — a 409 the receive screen turns into a question), then
 * either bring the archived item back with the stock, or shelve it as a new row.
 */
export type ArchivedOnReceive = 'ask' | 'unarchive' | 'new';
import { computeStockStatus } from '../common/utils/stock-status.util';
import { findOperationalAllocations, deriveReceiveStatus } from '../common/utils';
import { planVendorReceipt } from '../common/utils/vendor-allocation-receive.util';
import { InventoryEventService } from './inventory-event.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BomFulfillmentService } from '../bom-lists/bom-fulfillment.service';

@Injectable()
export class InventoryStockService {
  constructor(
    private prisma: PrismaClient,
    private eventService: InventoryEventService,
    private notifications: NotificationsService,
    private bomFulfillment: BomFulfillmentService,
    private allocation: InventoryAllocationService,
  ) {}

  /**
   * Manual stock adjustment with audit trail.
   *
   * Race-safe: we use Prisma's atomic `increment` (negative for decrement)
   * instead of read-compute-write. Two concurrent adjusts both apply,
   * neither overwrites the other. We then re-read to recompute status —
   * which is read-only, so a subsequent status update overwriting is
   * harmless (status is derived state). The negative-stock guard runs
   * inside the transaction via a conditional updateMany so we can't
   * commit a negative.
   */
  async adjustStock(currentUser: AuthenticatedUser, id: string, quantityChange: number, reason: string, fromProjectId?: string) {
    return this.prisma.$transaction(async (tx) => {
      // Locked so a write-off and an allotment at the same moment cannot both
      // pass against each other's old numbers (see lockItemRows).
      await lockItemRows(tx, [id]);
      const existing = await tx.inventoryItem.findUnique({ where: { id }, select: { stock: true, unit: true } });
      if (!existing) throw new NotFoundException('Item not found');

      // Guard against going below zero. If a concurrent adjust would also
      // decrement, the conditional updateMany below catches it (count=0).
      const projected = Number(existing.stock) + quantityChange;
      if (projected < 0) throw new BadRequestException('Stock cannot go below zero');

      // A downward adjustment (loss, shrinkage, a miscount) has to come out of
      // the UNALLOTTED pool. Letting it eat into project reservations would
      // break the invariant that reservations never exceed stock, and would do
      // it silently — some project would just quietly have fewer parts than the
      // page told them, with nothing recording which one lost out.
      //
      // Deciding WHICH project gives up its parts is the clerk's call, not the
      // software's — so a removal is taken from the unallotted pool unless the
      // clerk names a project, in this same window (owner, 4 Nov; it used to
      // send them to the Allot Items page first). Named, that project's
      // reservation and the stock go down together, and Item History says
      // which project it was.
      let fromNote = '';
      if (quantityChange < 0) {
        const wanted = Math.abs(quantityChange);
        if (fromProjectId) {
          const link = await tx.inventoryItemProject.findUnique({
            where: { inventoryItemId_projectId: { inventoryItemId: id, projectId: fromProjectId } },
            select: { allottedQty: true, project: { select: { name: true } } },
          });
          const held = Number(link?.allottedQty ?? 0);
          if (!link || held < wanted) {
            throw new BadRequestException(
              `${link?.project?.name ?? 'That project'} holds only ${held} of this item, so ${wanted} cannot come out of its allotment.`,
            );
          }
          await tx.inventoryItemProject.update({
            where: { inventoryItemId_projectId: { inventoryItemId: id, projectId: fromProjectId } },
            data: { allottedQty: { decrement: wanted } },
          });
          fromNote = ` — taken from ${link.project.name}'s allotment (${held} → ${held - wanted}${existing.unit ? ` ${existing.unit}` : ''})`;
        } else {
          const unallotted = await this.allocation.availableFor(tx, id, null);
          if (unallotted < wanted) {
            throw new BadRequestException(
              `Only ${unallotted} of this item is unallotted, so ${wanted} cannot come from there. ` +
                `Choose the project to take it from, or change the allotment, in this window.`,
            );
          }
        }
      }

      const conditional = await tx.inventoryItem.updateMany({
        where: { id, stock: existing.stock },
        data: { stock: { increment: quantityChange } },
      });
      if (conditional.count === 0) {
        throw new BadRequestException('Stock changed by another operation — retry');
      }

      const updated = await tx.inventoryItem.update({
        where: { id },
        // An adjustment is a person typing a correction, not the workflow
        // moving stock, so it counts as a hand edit. Issue, return and receipt
        // deliberately do not stamp this.
        data: {
          status: computeStockStatus(projected),
          lastEditedAt: new Date(),
          lastEditedById: currentUser.id,
        },
      });

      await this.eventService.logEvent(tx, {
        inventoryItemId: id,
        eventType: InventoryEventType.ADJUSTMENT,
        quantityChange,
        stockAfter: projected,
        performedById: currentUser.id,
        notes: `${reason}${fromNote}`,
      });

      return updated;
    });
  }

  /**
   * Receive items from a procurement indent into inventory.
   *
   * Two paths, chosen by whether the indent has operational vendor allocations:
   *
   *   - PER-VENDOR (indent split across vendors): each vendor's shipment is
   *     received independently. Pass `vendorName` to scope the receive to one
   *     vendor's pending lines — its items are shelved + become claimable
   *     immediately, that vendor's allocations are stamped received, and the
   *     indent derives to PARTIALLY_RECEIVED (others still in transit) or
   *     RECEIVED (everything has now landed). Omitting `vendorName` receives all
   *     still-pending allocations at once.
   *
   *   - LEGACY all-or-nothing (no allocations): the whole indent is shelved in
   *     one shot and flipped straight to RECEIVED. Unchanged behaviour.
   */
  async receiveFromIndent(
    currentUser: AuthenticatedUser,
    indentId: string,
    items: Array<{ indentItemId?: string; inventoryItemId?: string; name?: string; qty: number; unit?: string; category?: string; departmentId?: string; routeAs?: 'INVENTORY' | 'ASSET' }>,
    vendorName?: string,
    archived: ArchivedOnReceive = 'ask',
  ) {
    // Validate the payload BEFORE touching the database, so a bad request is
    // answered by what is actually wrong with it rather than by whatever the
    // indent lookup happens to say first.
    //
    // Items are always received into the indent's own department. We don't trust
    // a client-supplied `item.departmentId` to override that — otherwise an
    // INVENTORY user could route stock from indent IND-001 (Dept A) into Dept B.
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException('No items supplied.');
    }
    // A line received as 0 means "did not come in this delivery". It used to
    // reject the WHOLE receive, so a vendor sending 3 of 4 items left all 3
    // un-bookable. Now the 0 lines are dropped here — the rest is booked and
    // those lines stay outstanding for a later delivery. Negative or
    // non-numeric is still a mistake, and an all-zero receive has nothing in it.
    const badQty = items.find((it) => !Number.isFinite(Number(it.qty)) || Number(it.qty) < 0);
    if (badQty) {
      throw new BadRequestException(`"${badQty.name || badQty.inventoryItemId || 'A line'}": qty must be 0 or more.`);
    }
    items = items.filter((it) => Number(it.qty) > 0);
    if (items.length === 0) {
      throw new BadRequestException('Nothing to receive — every line is 0.');
    }

    // Lines the clerk marked "For Asset" are capital equipment, not consumable
    // stock: they go to Finance as an AssetIntake instead of onto the shelf.
    //
    // Only `shelfItems` is given the inventory-bound subset. Everything else
    // below still sees the FULL `items` list on purpose — the per-vendor
    // allocation accounting records what the VENDOR DELIVERED, and an
    // asset-routed unit was delivered; it just went somewhere else afterwards.
    // Excluding them there would understate receivedQty and could leave an
    // indent stuck at PARTIALLY_RECEIVED with nothing outstanding.
    const assetLines = items.filter((it) => it.routeAs === 'ASSET');
    for (const line of assetLines) {
      if (!line.name || !String(line.name).trim()) {
        throw new BadRequestException('An asset-routed line needs a name — it becomes the asset\'s name in the register.');
      }
      const q = Number(line.qty);
      if (!Number.isFinite(q) || q < 1) {
        throw new BadRequestException(`"${line.name}": an asset-routed line needs a quantity of at least 1.`);
      }
    }

    // Bringing an archived item back is the Inventory desk's call alone
    // (owner, 28 Oct), on this route as on the Unarchive button.
    if (archived === 'unarchive' && currentUser.role !== UserRole.INVENTORY) {
      throw new ForbiddenException('Only the Inventory team can unarchive an item — shelve it as new, or ask Inventory to receive it.');
    }

    const indent = await this.prisma.indent.findUnique({ where: { id: indentId } });
    if (!indent) throw new NotFoundException('Indent not found');

    if (archived === 'ask') {
      const hits = await this.archivedLinesIn(items.filter((it) => it.routeAs !== 'ASSET'), indent.departmentId);
      if (hits.length > 0) {
        throw new ConflictException({
          code: 'ARCHIVED_ON_RECEIVE',
          message: hits.length === 1
            ? `"${hits[0].name}" is archived — unarchive it and add this delivery?`
            : `${hits.length} items in this delivery are archived — unarchive them and add the delivery?`,
          details: { items: hits },
        });
      }
    }

    return this.prisma.$transaction(async (tx) => {
      // Row-level lock on the Indent for the lifetime of this transaction.
      //
      // Why: the existence checks below plus the INSERTs inside the shelf loop
      // need to be atomic against concurrent `receiveFromIndent` calls for the
      // SAME indent. Without this lock, two clerks clicking Receive within
      // milliseconds could both see "no STOCK_IN yet" (or both read an
      // allocation as un-received) before either commits, then both proceed
      // and write duplicate STOCK_IN rows + double the stock.
      //
      // SELECT FOR UPDATE acquires an exclusive row lock that's automatically
      // released on commit/rollback. Different indents lock independently,
      // so overall throughput is unaffected — only same-indent calls
      // serialise. This is the standard Postgres idiom for "claim then
      // mutate" patterns.
      //
      // Why raw SQL instead of `tx.indent.findUnique`: Prisma doesn't expose
      // FOR UPDATE in its query builder. $queryRaw with a tagged template
      // is safe — the indentId is parametrised, not string-interpolated.
      // Raw FOR UPDATE bypasses Prisma's soft-delete middleware, so we
      // explicitly filter `deletedAt IS NULL`. Without it, a soft-deleted
      // indent could still be receive-locked + progressed to RECEIVED,
      // leaking stock for an indent the admin already cancelled.
      await tx.$queryRaw`SELECT id FROM "Indent" WHERE id = ${indentId} AND "deletedAt" IS NULL FOR UPDATE`;

      // Hand the asset-routed lines to Finance. One AssetIntake row per line,
      // carrying a SNAPSHOT of the commercial facts (name / qty / unit value /
      // currency) so the queue still reads correctly if the indent line is
      // later edited — `indentItemId` is a nullable SET NULL link, not the
      // source of truth for display.
      //
      // Inside the same transaction as the shelving so a receive is atomic: a
      // clerk never ends up with half the delivery shelved and the asset lines
      // lost, or vice versa.
      let assetIntakeCount = 0;
      if (assetLines.length > 0) {
        // Per-unit cost comes from the indent line the clerk routed, so the
        // asset's purchaseValue defaults to what was actually paid per unit
        // rather than making Finance retype it.
        const assetItemIds = assetLines
          .map((l) => l.indentItemId)
          .filter((v): v is string => !!v);
        const srcLines = assetItemIds.length
          ? await tx.indentItem.findMany({
              where: { id: { in: assetItemIds }, indentId: indent.id },
              select: { id: true, unitAmount: true, currency: true },
            })
          : [];
        const srcById = new Map(srcLines.map((r: any) => [r.id, r]));
        const unitValueFor = (line: { indentItemId?: string }) => {
          const src = line.indentItemId ? srcById.get(line.indentItemId) : undefined;
          return src
            ? { unitValue: src.unitAmount, currency: src.currency }
            : { unitValue: null, currency: indent.currency };
        };
        for (const line of assetLines) {
          const { unitValue, currency } = unitValueFor(line);
          await tx.assetIntake.create({
            data: {
              name: String(line.name).trim(),
              qty: Number(line.qty),
              unitValue,
              currency,
              // The asset belongs to the department the indent was raised for,
              // not to whoever happens to be receiving it.
              departmentId: indent.departmentId,
              indentId: indent.id,
              indentSerialNo: indent.serialNo,
              indentItemId: line.indentItemId ?? null,
              routedById: currentUser.id,
            },
          });
          assetIntakeCount++;
        }

        // Tell the finance desk there is something waiting. Without this the
        // only way to notice is to open the Fixed Assets page and look at the
        // badge.
        const financeUsers = await tx.user.findMany({
          where: {
            role: { in: [UserRole.ASSOCIATE_FINANCE, UserRole.FINANCE] },
            isActive: true,
            deletedAt: null,
          },
          select: { id: true },
        });
        const names = assetLines.map((l) => l.name).join(', ');
        await this.notifications.createManyNotifications(
          financeUsers
            .map((u: { id: string }) => u.id)
            .filter((id: string) => id !== currentUser.id)
            .map((userId: string) => ({
              userId,
              type: 'INFO' as const,
              title: `Asset${assetLines.length === 1 ? '' : 's'} to register — ${indent.serialNo}`,
              message:
                `${currentUser.name} received ${assetLines.length} asset-tagged line(s) on ${indent.serialNo} ` +
                `(${names}) and routed them to you. Register them from Fixed Assets → Receive from inventory.`,
              relatedEntityId: indent.id,
              relatedEntityType: 'INDENT',
            })),
          tx,
        );
      }

      // Defensive cross-indent check. Block payloads that claim an
      // indentItemId from a DIFFERENT indent — without this, an INVENTORY
      // user could craft a body that links the wrong indent line to a fresh
      // inventory row, silently corrupting traceability + my-claims results.
      // One round-trip: batch all supplied indentItemIds and verify they
      // belong to this indent.
      const supplied = items.map(it => it.indentItemId).filter((x): x is string => !!x);
      if (supplied.length > 0) {
        const owned = await tx.indentItem.findMany({
          where: { id: { in: supplied }, indentId },
          select: { id: true },
        });
        if (owned.length !== supplied.length) {
          throw new BadRequestException(
            `One or more indent line IDs don't belong to indent ${indent.serialNo}.`,
          );
        }
      }

      // Branch: per-vendor when this indent has operational allocations,
      // otherwise the legacy all-or-nothing path.
      const allocations = await findOperationalAllocations(tx, indentId);
      // assetIntakeCount rides along on whichever branch runs — it's what
      // ReceiveIndentModal reads to say "N line(s) sent to Associate Finance as
      // assets" in its success toast. Merged here rather than threaded through
      // both private methods, neither of which knows about asset routing.
      const outcome =
        allocations.length > 0
          ? await this.receivePerVendor(tx, currentUser, indent, items, allocations, vendorName, archived)
          : await this.receiveLegacy(tx, currentUser, indent, items, archived);
      return { ...outcome, assetIntakeCount };
    });
  }

  /**
   * Shelf a batch of received items into inventory: increment existing rows /
   * create new ones, log a STOCK_IN event, and backfill the indent line's
   * inventoryItemId. Shared by both receive paths. Returns the post-update
   * InventoryItem rows. Caller must already hold the indent FOR UPDATE lock.
   */
  /**
   * Delivery lines that would land on an archived item: by id (an indent line
   * linked to a row since archived), or by name when no live row has it.
   */
  private async archivedLinesIn(
    items: Array<{ indentItemId?: string; inventoryItemId?: string; name?: string }>,
    departmentId: string | null,
  ) {
    const hits: Array<{ indentItemId?: string; name: string; archived: NonNullable<Awaited<ReturnType<typeof findArchivedMatch>>> }> = [];
    for (const it of items) {
      if (it.inventoryItemId) {
        // Not a row an "Undo upload" took back (that never happened — a new
        // row is made), and not one with a live twin: the delivery lands on
        // the live row either way, so there is nothing to ask.
        const row = await this.prisma.inventoryItem.findFirst({
          where: { id: it.inventoryItemId, deletedAt: { not: null }, uploadUndoneAt: null },
          select: { id: true, name: true, departmentId: true, stock: true, unit: true, deletedAt: true, department: { select: { name: true } } },
        });
        if (row && !(await findItemNameClash(this.prisma, row.name, row.departmentId, row.id))) {
          hits.push({ indentItemId: it.indentItemId, name: row.name, archived: {
            id: row.id, name: row.name, stock: Number(row.stock), unit: row.unit, archivedAt: row.deletedAt, departmentName: row.department?.name ?? null,
          } });
        }
      } else if (it.name && !(await findItemNameClash(this.prisma, it.name, departmentId))) {
        const match = await findArchivedMatch(this.prisma, it.name, departmentId);
        if (match) hits.push({ indentItemId: it.indentItemId, name: it.name, archived: match });
      }
    }
    return hits;
  }

  private async shelfItems(
    tx: any,
    currentUser: AuthenticatedUser,
    indent: any,
    items: Array<{ indentItemId?: string; inventoryItemId?: string; name?: string; qty: number; unit?: string; category?: string; departmentId?: string; routeAs?: 'INVENTORY' | 'ASSET' }>,
    archived: ArchivedOnReceive = 'ask',
  ): Promise<any[]> {
    const results: any[] = [];
    // Asset-routed lines never reach the shelf: they were handed to Finance as
    // an AssetIntake in receiveFromIndent. Filtering HERE rather than at the
    // two call sites means both receive paths are correct by construction, and
    // the per-vendor allocation accounting in receivePerVendor still sees the
    // full delivery — an asset-routed unit WAS delivered by the vendor, it just
    // went somewhere other than stock.
    items = items.filter((it) => it.routeAs !== 'ASSET');

    for (const item of items) {
      if (!Number.isFinite(item.qty) || item.qty <= 0) {
        throw new BadRequestException(`Item "${item.name || item.inventoryItemId}": qty must be a positive number.`);
      }

      let invItem: any;

      if (item.inventoryItemId) {
        // `deletedAt: undefined` lets an archived row through the soft-delete
        // filter, so a delivery against it can bring it back (see below).
        invItem = await tx.inventoryItem.findFirst({ where: { id: item.inventoryItemId, deletedAt: undefined } });
        if (!invItem) {
          throw new BadRequestException(`Inventory item ${item.inventoryItemId} not found.`);
        }
        if (invItem.departmentId && indent.departmentId && invItem.departmentId !== indent.departmentId) {
          throw new BadRequestException(
            `Item ${invItem.name} belongs to a different department than the indent. Stocking into a different department is not allowed.`,
          );
        }

        // Where the delivery goes when the linked row is archived. A live row
        // of the same name always wins: unarchiving next to it would break
        // the live-name unique index (a bare 500 that rolled back the whole
        // delivery), and creating a "new" one would hit the same index. The
        // clerk said "this part arrived", and the live row IS this part, so
        // the stock goes there and the archived row stays archived.
        let targetId: string = invItem.id;
        let revive = false;
        if (invItem.deletedAt) {
          const twin = await findItemNameClash(tx, invItem.name, invItem.departmentId, invItem.id);
          if (twin) {
            targetId = twin.id;
          } else if (archived === 'unarchive' && !invItem.uploadUndoneAt) {
            revive = true;
          } else if (archived === 'new' || invItem.uploadUndoneAt) {
            // "Shelve as new" — or a row an undone upload took back, which
            // counts as never created. A fresh row with the same name, none
            // of the old one's history.
            const fresh = await tx.inventoryItem.create({
              data: {
                name: invItem.name,
                category: invItem.category,
                stock: 0,
                unit: invItem.unit,
                // The archived row's own department — the one the twin check
                // above just looked in, so this create cannot collide.
                departmentId: invItem.departmentId,
                status: computeStockStatus(0),
              },
            });
            targetId = fresh.id;
          } else {
            // 'ask' only reaches here if the item was archived after the
            // question was decided — ask again rather than guess.
            throw new ConflictException(`"${invItem.name}" was archived while this delivery was being booked — receive it again to choose.`);
          }
        }

        // Atomic increment — concurrent receives don't lose updates the
        // way `stock: newStock` (read-compute-write) would.
        invItem = await tx.inventoryItem.update({
          where: { id: targetId },
          data: {
            stock: { increment: item.qty },
            totalReceived: { increment: item.qty },
            ...(revive ? { deletedAt: null } : {}),
          },
        });
        // Status is derived state — recompute after the increment lands.
        invItem = await tx.inventoryItem.update({
          where: { id: targetId },
          data: { status: computeStockStatus(Number(invItem.stock)) },
        });
      } else if (item.name) {
        // Received by NAME rather than by id — top up the existing row if this
        // part is already in the catalogue, and only create when it genuinely
        // is not.
        //
        // This branch used to create unconditionally, which made goods-receipt
        // a duplicate factory: every delivery booked in by name against a part
        // already on the shelf produced a SECOND row holding that delivery's
        // quantity, while the original kept its own. Stock for one part ends up
        // split across rows nobody knows are siblings, the picker lists the
        // same name twice with nothing to choose between them, and issuing
        // against one leaves the other looking untouched. It is the worst of
        // the three creation paths because it fires during ordinary operations,
        // not just when someone uploads a spreadsheet.
        //
        // Incrementing is right HERE, where the importer refuses: "more of this
        // arrived" is unambiguous, whereas a repeated upload might equally be
        // the wrong file. Same rule for what counts as the same part, though —
        // findItemNameClash, so all three paths agree.
        // An archived item of this name comes back with the delivery when the
        // clerk said so; otherwise ("create new") the branch below makes a row.
        const existing = (await findItemNameClash(tx, item.name, indent.departmentId))
          ?? (archived === 'unarchive' ? await findArchivedMatch(tx, item.name, indent.departmentId) : null);
        if (existing) {
          invItem = await tx.inventoryItem.update({
            where: { id: existing.id },
            // Atomic increment, matching the by-id branch above: two receives
            // landing together must not lose one another's quantity.
            data: {
              stock: { increment: item.qty },
              totalReceived: { increment: item.qty },
              ...('archivedAt' in existing ? { deletedAt: null } : {}),
            },
          });
          invItem = await tx.inventoryItem.update({
            where: { id: existing.id },
            data: { status: computeStockStatus(Number(invItem.stock)) },
          });
        } else {
          const stock = item.qty;
          invItem = await tx.inventoryItem.create({
            data: {
              name: item.name,
              category: (item.category as ComponentCategory) || 'ELECTRONIC_PASSIVE',
              stock,
              unit: item.unit || 'PCS',
              departmentId: indent.departmentId,
              status: computeStockStatus(stock),
              totalReceived: item.qty,
            },
          });
        }
      } else {
        throw new BadRequestException('Each item must specify either inventoryItemId or name.');
      }

      await this.eventService.logEvent(tx, {
        inventoryItemId: invItem.id,
        eventType: InventoryEventType.STOCK_IN,
        quantityChange: item.qty,
        stockAfter: Number(invItem.stock),
        performedById: currentUser.id,
        indentId: indent.id,
        source: InventoryEventSource.PROCUREMENT,
        notes: `Received from indent ${indent.serialNo}`,
      });

      // Backfill the indent line's inventoryItemId so my-claims (and any
      // future reverse lookup) can navigate from the indent to the new/
      // existing inventory row. Without this, indents that created a fresh
      // InventoryItem on receive stay orphaned and never surface in the
      // requester's claim list — which is exactly what the "click the
      // notification → form auto-fills" path depends on.
      if (item.indentItemId) {
        await tx.indentItem.update({
          where: { id: item.indentItemId },
          data: { inventoryItemId: invItem.id },
        });
      }

      results.push(invItem);
    }

    return results;
  }

  /**
   * Legacy all-or-nothing receive: no vendor allocations, so the whole indent
   * is shelved in one go and flipped to RECEIVED.
   */
  private async receiveLegacy(
    tx: any,
    currentUser: AuthenticatedUser,
    indent: any,
    items: any[],
    archived: ArchivedOnReceive = 'ask',
  ) {
    // Idempotency guard — prevent two clerks from shelving the same indent
    // twice. We can't gate on `status != RECEIVED` because procurement
    // legitimately flips the indent to RECEIVED BEFORE the clerk shelves it
    // (that's the trigger that puts the indent in their queue + fires the
    // notification). Instead we check by side-effect: if any STOCK_IN event
    // already references this indent, the shelf-in has already happened.
    // Combined with the FOR UPDATE lock this is fully race-free.
    const existingStockIn = await tx.inventoryEvent.findFirst({
      where: { indentId: indent.id, eventType: InventoryEventType.STOCK_IN },
      select: { id: true },
    });
    if (existingStockIn) {
      throw new BadRequestException(
        `Indent ${indent.serialNo} has already been shelved — its items are in stock. Re-receiving would double-count.`,
      );
    }
    // Only goods that were paid for and ordered can arrive. This path booked
    // stock on a PENDING, REJECTED or CANCELLED indent and then flipped it to
    // RECEIVED. Read under the row lock taken by the caller.
    const current = await tx.indent.findUnique({ where: { id: indent.id }, select: { status: true } });
    const RECEIVABLE = ['PAYMENT_DONE', 'ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED', 'RECEIVED'];
    if (!current || !RECEIVABLE.includes(current.status)) {
      throw new BadRequestException(
        `Indent ${indent.serialNo} is ${String(current?.status ?? 'gone').replace(/_/g, ' ').toLowerCase()} — only a paid and ordered indent can be received.`,
      );
    }
    // No more of a line than was asked for.
    const lineIds = items.map((it) => it.indentItemId).filter((x): x is string => !!x);
    if (lineIds.length > 0) {
      const lines = await tx.indentItem.findMany({ where: { id: { in: lineIds } }, select: { id: true, name: true, qty: true } });
      const byId = new Map(lines.map((l: any) => [l.id, l]));
      const sums = new Map<string, number>();
      for (const it of items) if (it.indentItemId) sums.set(it.indentItemId, (sums.get(it.indentItemId) ?? 0) + Number(it.qty));
      for (const [id, q] of sums) {
        const line: any = byId.get(id);
        if (line && q > Number(line.qty) + 1e-9) {
          throw new BadRequestException(`"${line.name}": receiving ${q} but only ${Number(line.qty)} was ordered.`);
        }
      }
    }

    // Status flip + actualDeliveryDate are idempotent — safe even if
    // procurement already set them. updateMany returns count=0 on a no-op.
    await tx.indent.updateMany({
      where: { id: indent.id, status: { not: 'RECEIVED' } },
      data: { status: 'RECEIVED', actualDeliveryDate: new Date() },
    });

    const results = await this.shelfItems(tx, currentUser, indent, items, archived);

    await tx.indentStatusLog.create({
      data: {
        indentId: indent.id,
        fromStatus: indent.status,
        toStatus: 'RECEIVED',
        changedById: currentUser.id,
        notes: `Received ${results.length} item(s) into inventory by ${currentUser.name}.`,
      },
    });

    // BOM fulfilment hook: a fully-received BOM indent spawns one APPROVED
    // issue-request per shelved line (so the clerk hands the procured component
    // to the requester) and then re-checks whether the whole BOM is now done.
    await this.fulfilBomIndent(tx, currentUser, indent);

    await this.notifyReceived(tx, currentUser, indent, results, { partial: false, isBomIndent: !!indent.bomListId });

    return { receivedCount: results.length, items: results, status: 'RECEIVED', fullyReceived: true };
  }

  /**
   * Shared BOM hook for a FULLY-received indent: spawn the per-line
   * issue-requests + re-evaluate BOM completion. No-op for non-BOM indents
   * (the service methods bail on a null bomListId / non-ROUTED BOM).
   */
  private async fulfilBomIndent(tx: any, currentUser: AuthenticatedUser, indent: any) {
    if (!indent.bomListId) return;
    await this.bomFulfillment.spawnIssueRequestsForReceivedIndent(tx, indent.id, currentUser.id);
    await this.bomFulfillment.maybeCompleteBom(tx, indent.bomListId, currentUser.id);
  }

  /**
   * Per-vendor receive: shelf one vendor's shipment (or all still-pending
   * allocations when no vendor is named), stamp that vendor's allocations
   * received, and derive the indent's new status — PARTIALLY_RECEIVED while
   * other vendors are still in transit, RECEIVED once every allocation lands.
   */
  private async receivePerVendor(
    tx: any,
    currentUser: AuthenticatedUser,
    indent: any,
    items: any[],
    allocations: Array<{ id: string; vendorName: string; indentItemId: string; allocatedQty: any; actualDeliveryDate: Date | null }>,
    vendorName?: string,
    archived: ArchivedOnReceive = 'ask',
  ) {
    // Pre-migration safety: indents shelved the OLD all-or-nothing way carry
    // STOCK_IN rows but no allocation has a delivery date (the column didn't
    // exist then). Re-shelving such an indent would double-count. Once the
    // per-vendor path has run even once, at least one allocation carries a
    // date, so this guard only ever fires for genuinely-already-shelved
    // pre-migration indents — legitimate partial receives sail through.
    // A part-delivered line has stock in but no delivery date yet (the date
    // marks it complete), so it counts as "per-vendor tracking has run" too —
    // otherwise the rest of a short delivery was refused as a pre-migration
    // re-receive.
    const anyAllocReceived = allocations.some(a => a.actualDeliveryDate != null || Number((a as any).receivedQty ?? 0) > 0);
    if (!anyAllocReceived) {
      const priorStockIn = await tx.inventoryEvent.findFirst({
        where: { indentId: indent.id, eventType: InventoryEventType.STOCK_IN },
        select: { id: true },
      });
      if (priorStockIn) {
        throw new BadRequestException(
          `Indent ${indent.serialNo} was already received (before per-vendor tracking) — its items are in stock. Re-receiving would double-count.`,
        );
      }
    }

    // Scope to the named vendor's still-pending allocations (or every pending
    // allocation when no vendor is named).
    const targetAllocs = allocations.filter(
      a => (!vendorName || a.vendorName === vendorName) && a.actualDeliveryDate == null,
    );
    if (targetAllocs.length === 0) {
      throw new BadRequestException(
        vendorName
          ? `Vendor "${vendorName}" has no pending shipment on indent ${indent.serialNo} (already received, or not allocated here).`
          : `All vendor shipments for indent ${indent.serialNo} have already been received.`,
      );
    }

    // Procurement handoff gate. Inventory's "Receive from Procurement" is the
    // SECOND half of a two-step flow: procurement marks a vendor's order RECEIVED
    // (their cycle ends), THEN inventory physically shelves it. Without this gate
    // a clerk could book stock for a vendor still AWAITING_PAYMENT / ORDERED /
    // IN_TRANSIT — i.e. goods procurement never confirmed arrived (or even paid
    // for). We only enforce when a vendor is named (the per-vendor split path);
    // the legacy all-or-nothing path is already gated on indent.status === RECEIVED.
    if (vendorName) {
      const orders = await tx.vendorOrder.findMany({
        where: { indentId: indent.id, vendorName },
        select: { status: true },
      });
      // Prefer a live order if a re-quote left a CANCELLED duplicate behind.
      const live = orders.find((o) => o.status !== 'CANCELLED') || orders[0];
      if (!live || live.status !== 'RECEIVED') {
        throw new BadRequestException(
          `Vendor "${vendorName}" hasn't been marked received by procurement yet` +
            `${live ? ` (currently ${live.status})` : ' (no active order)'} — procurement confirms arrival before inventory can shelf it.`,
        );
      }
    } else {
      // No vendor named = "receive everything pending". That skipped the gate
      // above entirely, and booked unpaid and cancelled vendors' lines too.
      // Narrowed to the vendors procurement has marked received.
      const orders = await tx.vendorOrder.findMany({
        where: { indentId: indent.id },
        select: { vendorName: true, status: true },
      });
      const arrived = new Set(
        orders.filter((o: any) => o.status === 'RECEIVED').map((o: any) => o.vendorName),
      );
      const ready = targetAllocs.filter((a) => arrived.has(a.vendorName));
      if (ready.length === 0) {
        throw new BadRequestException(
          `No vendor on indent ${indent.serialNo} has been marked received by procurement yet — procurement confirms arrival before inventory can shelf it.`,
        );
      }
      targetAllocs.splice(0, targetAllocs.length, ...ready);
    }

    // When a specific vendor is named, every supplied line must belong to that
    // vendor's pending allocations — otherwise a single "vendor X arrived"
    // action could over-shelf items that actually ship from another vendor.
    {
      const allowedItemIds = new Set(targetAllocs.map(a => a.indentItemId));
      const stray = items.find(it => it.indentItemId && !allowedItemIds.has(it.indentItemId));
      if (stray) {
        throw new BadRequestException(
          `Item ${stray.name || stray.indentItemId} is not part of ${vendorName ? `vendor "${vendorName}"'s` : 'any arrived'} pending shipment on indent ${indent.serialNo}.`,
        );
      }
    }

    // What this delivery does to each allocation — see planVendorReceipt.
    // Planned BEFORE shelving so an over-receipt is refused with nothing booked.
    const plan = planVendorReceipt(targetAllocs as any, items);
    if (plan.errors.length > 0) throw new BadRequestException(plan.errors.join(' '));

    const results = await this.shelfItems(tx, currentUser, indent, items, archived);

    const now = new Date();
    const completedIds = new Set<string>();
    for (const u of plan.updates) {
      if (u.complete) completedIds.add(u.id);
      await tx.vendorAllocation.update({
        where: { id: u.id },
        data: {
          receivedQty: u.receivedQty,
          // The delivery date marks the line done, so it is set only when
          // everything allocated has arrived. Shelving is the terminal
          // physical stage, so a completed line is always REACHED.
          ...(u.complete ? { actualDeliveryDate: now, shipmentStage: 'REACHED' } : {}),
        },
      });
    }

    // Derive the indent's new status across ALL operational allocations,
    // treating the ones just stamped as received.
    const verdict = deriveReceiveStatus(
      allocations.map(a => ({ actualDeliveryDate: completedIds.has(a.id) ? now : a.actualDeliveryDate })),
    );
    const fullyReceived = verdict === 'RECEIVED';
    const targetStatus = fullyReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED';

    // Never downgrade a terminal / already-RECEIVED indent (e.g. procurement
    // manually marked RECEIVED before the clerk shelved). The guarded
    // updateMany is a no-op there; receivedQty + actualDeliveryDate above are
    // still recorded so per-vendor accounting stays accurate.
    await tx.indent.updateMany({
      where: { id: indent.id, status: { notIn: ['RECEIVED', 'CANCELLED'] } },
      data: { status: targetStatus, ...(fullyReceived ? { actualDeliveryDate: now } : {}) },
    });

    const vendorLabel = vendorName || 'vendor';
    await tx.indentStatusLog.create({
      data: {
        indentId: indent.id,
        fromStatus: indent.status,
        toStatus: targetStatus,
        changedById: currentUser.id,
        notes: fullyReceived
          ? `Final shipment received (${vendorLabel}) — ${results.length} item(s) shelved by ${currentUser.name}. Indent fully received.`
          : `Received ${vendorLabel}'s shipment — ${results.length} item(s) shelved by ${currentUser.name}. Indent partially received (other vendors still in transit).`,
      },
    });

    // BOM fulfilment hook fires only on the FINAL shipment — issue-requests
    // spawn once every line has landed (matches "BOM completes only when every
    // line is issued to the user"). Partial BOM receives just shelf + wait.
    if (fullyReceived) {
      await this.fulfilBomIndent(tx, currentUser, indent);
    }

    await this.notifyReceived(tx, currentUser, indent, results, { partial: !fullyReceived, vendorName, isBomIndent: !!indent.bomListId });

    return { receivedCount: results.length, items: results, status: targetStatus, fullyReceived };
  }

  /**
   * Notify the indent's stakeholders (creator + responsible persons) that
   * their items have landed and are claimable. Partial deliveries say so and
   * note that the rest is still in transit.
   */
  private async notifyReceived(
    tx: any,
    currentUser: AuthenticatedUser,
    indent: any,
    results: any[],
    opts: { partial: boolean; vendorName?: string; isBomIndent?: boolean },
  ) {
    const stakeholders = new Set<string>([indent.createdById]);
    const rps = await tx.indentResponsiblePerson.findMany({
      where: { indentId: indent.id },
      select: { userId: true },
    });
    for (const rp of rps) stakeholders.add(rp.userId);
    stakeholders.delete(currentUser.id); // don't notify yourself

    const vendorPart = opts.vendorName ? ` from ${opts.vendorName}` : '';

    // BOM-spawned indent: the requester does NOT raise a claim — a fully
    // received BOM indent auto-spawns the issue-requests and inventory hands
    // the components over directly. So the copy says "will be issued to you"
    // (no claim CTA) and links back to the source BOM, not the inventory item.
    if (opts.isBomIndent) {
      // The BOM raiser is the person who actually wants these components, but
      // a BOM-spawned indent is auto-raised (its createdById is the routing
      // actor, not the requester) and the raiser isn't guaranteed to be on the
      // indent's responsible-persons list. Pull the source BOM's creator in
      // explicitly so the person who raised the BOM always hears it landed.
      if (indent.bomListId) {
        const bom = await tx.bomList.findUnique({
          where: { id: indent.bomListId },
          select: { createdById: true },
        });
        if (bom?.createdById && bom.createdById !== currentUser.id) {
          stakeholders.add(bom.createdById);
        }
      }
      const title = opts.partial
        ? `Partial delivery — ${indent.serialNo}`
        : `BOM items received — ${indent.serialNo}`;
      const message = opts.partial
        ? `Part of your BOM order ${indent.serialNo}${vendorPart} has arrived. The rest is still on its way — the inventory team will hand everything over once the full order is in.`
        : `Everything ordered for ${indent.serialNo} has arrived. The inventory team will hand it over to you — no action needed.`;
      await this.notifications.createManyNotifications(
        [...stakeholders].map((userId) => ({
          userId,
          type: 'INFO' as const,
          title,
          message,
          relatedEntityId: indent.bomListId,
          relatedEntityType: 'BOM_LIST',
        })),
        tx,
      );
      return;
    }

    // Single-item delivery → deep-link directly to the Request Component flow
    // for that inventoryItem. Multi-item → fall back to the generic indent link.
    const singleItemId = results.length === 1 ? results[0].id : null;
    const itemPart = results.length === 1 ? results[0].name : `${results.length} item(s)`;
    const title = opts.partial ? `Partial delivery — ${indent.serialNo}` : `Indent received — ${indent.serialNo}`;
    const message = opts.partial
      ? `Part of ${indent.serialNo}${vendorPart} has arrived. ${itemPart} now in stock — you can raise a request to claim it. Remaining items are still in transit.`
      : `${itemPart} now in stock — you can raise a request to claim it.`;

    await this.notifications.createManyNotifications(
      [...stakeholders].map((userId) => ({
        userId,
        type: 'INFO' as const,
        title,
        message,
        relatedEntityId: singleItemId || indent.id,
        relatedEntityType: singleItemId ? 'INVENTORY_ITEM_AVAILABLE' : 'INDENT',
      })),
      tx,
    );
  }
}
