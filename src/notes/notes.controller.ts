import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { CurrentUser } from '../common/decorators';
import { NotesService } from './notes.service';
import { CreateNoteDto, UpdateNoteDto } from './dto/note.dto';

/**
 * Personal notepad.
 *
 * No @Roles: a note belongs to whoever wrote it, and every query is scoped to
 * the caller, so there is nothing a role gate would add beyond deciding who
 * gets a menu entry — which is a frontend decision. Procurement is the only
 * role with the page today.
 */
@Controller('notes')
@UseGuards(JwtAuthGuard, RolesGuard)
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Get()
  async findAll(@CurrentUser() user: any, @Query('search') search?: string) {
    return this.notes.findAll(user.id, search);
  }

  @Get(':id')
  findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.notes.findOne(user.id, id);
  }

  // Creating is cheap but unbounded — a runaway client (or a held-down key on a
  // "New note" button) should not be able to fill a table.
  @Throttle({ short: { limit: limitFor(30), ttl: 60_000 }, default: { limit: limitFor(60), ttl: 60_000 } })
  @Post()
  create(@CurrentUser() user: any, @Body() dto: CreateNoteDto) {
    return this.notes.create(user.id, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: UpdateNoteDto) {
    return this.notes.update(user.id, id, dto);
  }

  @Delete(':id')
  remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.notes.remove(user.id, id);
  }
}
