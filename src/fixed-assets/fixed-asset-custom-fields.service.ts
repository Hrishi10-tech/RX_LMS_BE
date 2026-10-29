import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaClient, AssetCategory, UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';

const ALLOWED_FIELD_TYPES = new Set(['text', 'number', 'date', 'dropdown', 'boolean']);

/**
 * Custom-field management for fixed assets. Admins define what extra fields
 * each category needs (e.g. RND_EQUIPMENT → serialNumber, manufacturer,
 * ratedPower); the asset modal renders those dynamically. Asset values for
 * those fields are written to FixedAssetCustomFieldValue keyed by
 * (fieldId, assetId).
 *
 * The pattern mirrors CustomColumn for inventory items — same shape, same
 * mental model. The dynamic-field renderer on the frontend treats this as
 * an extension of the static form rather than a separate UI.
 */
@Injectable()
export class FixedAssetCustomFieldsService {
    constructor(private prisma: PrismaClient) {}

    private assertAdmin(currentUser: AuthenticatedUser) {
        if (currentUser.role !== UserRole.ADMIN && currentUser.role !== UserRole.SUPER_ADMIN) {
            throw new ForbiddenException('Only ADMIN or SUPER_ADMIN can manage custom field definitions.');
        }
    }

    private assertSuperAdmin(currentUser: AuthenticatedUser) {
        if (currentUser.role !== UserRole.SUPER_ADMIN) {
            throw new ForbiddenException('Only SUPER_ADMIN can delete a custom field definition.');
        }
    }

    async listForCategory(category?: AssetCategory) {
        return this.prisma.fixedAssetCustomField.findMany({
            where: category ? { category } : undefined,
            orderBy: [{ category: 'asc' }, { order: 'asc' }, { createdAt: 'asc' }],
        });
    }

    async createField(currentUser: AuthenticatedUser, body: {
        category: AssetCategory;
        name: string;
        fieldType: string;
        options?: string[];
        required?: boolean;
        order?: number;
    }) {
        this.assertAdmin(currentUser);
        if (!body.name?.trim()) throw new BadRequestException('Field name is required.');
        if (!ALLOWED_FIELD_TYPES.has(body.fieldType)) {
            throw new BadRequestException(`fieldType must be one of: ${[...ALLOWED_FIELD_TYPES].join(', ')}`);
        }
        if (body.fieldType === 'dropdown' && (!body.options || body.options.length === 0)) {
            throw new BadRequestException('Dropdown fields must define at least one option.');
        }
        return this.prisma.fixedAssetCustomField.create({
            data: {
                category: body.category,
                name: body.name.trim(),
                fieldType: body.fieldType,
                options: body.options || [],
                required: !!body.required,
                order: body.order ?? 0,
            },
        });
    }

    async updateField(currentUser: AuthenticatedUser, id: string, body: Partial<{
        name: string;
        fieldType: string;
        options: string[];
        required: boolean;
        order: number;
    }>) {
        this.assertAdmin(currentUser);
        const field = await this.prisma.fixedAssetCustomField.findUnique({ where: { id } });
        if (!field) throw new NotFoundException('Field not found');
        if (body.fieldType && !ALLOWED_FIELD_TYPES.has(body.fieldType)) {
            throw new BadRequestException(`fieldType must be one of: ${[...ALLOWED_FIELD_TYPES].join(', ')}`);
        }
        // Field by field, not `data: body as any`. The controller takes
        // `@Body() body: any`, and the global ValidationPipe only strips
        // unknown properties when there is a DECORATED DTO to check against —
        // with `any` there is no metatype, so whitelist/forbidNonWhitelisted
        // never engage and the raw body reached Prisma. Confirmed exploitable:
        // PATCH with {"createdAt":"2001-01-01"} rewrote the row's createdAt.
        // Harmless-looking on a settings table, but it is the shape that lets
        // a caller write any column the model happens to have.
        const data: Record<string, unknown> = {};
        if (body.name !== undefined) data.name = String(body.name).trim();
        if (body.fieldType !== undefined) data.fieldType = body.fieldType;
        if (body.options !== undefined) data.options = body.options || [];
        if (body.required !== undefined) data.required = !!body.required;
        if (body.order !== undefined) data.order = body.order;

        return this.prisma.fixedAssetCustomField.update({
            where: { id },
            data,
        });
    }

    async deleteField(currentUser: AuthenticatedUser, id: string) {
        this.assertSuperAdmin(currentUser);
        // Values cascade via FK onDelete:Cascade — clean removal.
        await this.prisma.fixedAssetCustomField.delete({ where: { id } });
        return { deleted: true };
    }

    /**
     * Upsert values for an asset's custom fields. Called from the asset PATCH
     * flow when the caller includes a `customValues` object. Values for
     * fields belonging to OTHER categories are silently ignored — the
     * frontend should only send the active category's fields anyway.
     */
    async setValues(assetId: string, values: Record<string, string>) {
        if (!values || typeof values !== 'object') return;
        const fieldIds = Object.keys(values);
        if (fieldIds.length === 0) return;
        const knownFields = await this.prisma.fixedAssetCustomField.findMany({
            where: { id: { in: fieldIds } },
            select: { id: true },
        });
        const knownIds = new Set(knownFields.map(f => f.id));
        for (const [fieldId, value] of Object.entries(values)) {
            if (!knownIds.has(fieldId)) continue; // ignore stale frontend state
            const stringValue = value == null ? '' : String(value);
            if (stringValue === '') {
                await this.prisma.fixedAssetCustomFieldValue.deleteMany({
                    where: { fieldId, assetId },
                });
            } else {
                await this.prisma.fixedAssetCustomFieldValue.upsert({
                    where: { fieldId_assetId: { fieldId, assetId } },
                    create: { fieldId, assetId, value: stringValue },
                    update: { value: stringValue },
                });
            }
        }
    }

    async getValuesForAsset(assetId: string) {
        return this.prisma.fixedAssetCustomFieldValue.findMany({
            where: { assetId },
            include: { field: true },
        });
    }
}
