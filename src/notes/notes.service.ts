import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CreateNoteDto, UpdateNoteDto } from './dto/note.dto';

/**
 * A user's own notes. Every method is scoped by authorId.
 *
 * The scope is applied in the WHERE clause rather than checked after loading:
 * a findUnique followed by an ownership check is one early return away from
 * leaking somebody else's note, and 404 (not 403) keeps ids unprobeable — you
 * cannot learn that a note exists by asking for it.
 */
@Injectable()
export class NotesService {
  constructor(private prisma: PrismaClient) {}

  private static readonly SELECT = {
    id: true, title: true, body: true, pinned: true, createdAt: true, updatedAt: true,
  } as const;

  async findAll(userId: string, search?: string) {
    const where: any = { authorId: userId };
    const s = search?.trim();
    if (s) {
      where.OR = [
        { title: { contains: s, mode: 'insensitive' } },
        { body: { contains: s, mode: 'insensitive' } },
      ];
    }
    const items = await this.prisma.note.findMany({
      where,
      // Pinned first, then most recently touched — the note being worked from
      // stays where the hand expects it.
      orderBy: [{ pinned: 'desc' }, { updatedAt: 'desc' }],
      select: NotesService.SELECT,
      take: 500,
    });
    return { items, total: items.length };
  }

  async findOne(userId: string, id: string) {
    const note = await this.prisma.note.findFirst({
      where: { id, authorId: userId },
      select: NotesService.SELECT,
    });
    if (!note) throw new NotFoundException('Note not found');
    return note;
  }

  create(userId: string, dto: CreateNoteDto) {
    return this.prisma.note.create({
      data: { title: dto.title ?? null, body: dto.body ?? '', pinned: dto.pinned ?? false, authorId: userId },
      select: NotesService.SELECT,
    });
  }

  async update(userId: string, id: string, dto: UpdateNoteDto) {
    // updateMany, not update: it takes the authorId in the WHERE, so another
    // user's id simply matches nothing instead of updating a row it should
    // never have reached.
    const res = await this.prisma.note.updateMany({
      where: { id, authorId: userId },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.body !== undefined ? { body: dto.body } : {}),
        ...(dto.pinned !== undefined ? { pinned: dto.pinned } : {}),
      },
    });
    if (res.count === 0) throw new NotFoundException('Note not found');
    return this.findOne(userId, id);
  }

  async remove(userId: string, id: string) {
    const res = await this.prisma.note.deleteMany({ where: { id, authorId: userId } });
    if (res.count === 0) throw new NotFoundException('Note not found');
    return { message: 'Deleted' };
  }
}
