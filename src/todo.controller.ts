import { Controller, Get, Query } from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import { Todo } from './todo.service';

@Controller('todo')
export class TodoController {
  constructor(private readonly todo: Todo) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.todo.list(user.id, Math.min(100, Math.max(1, Number(limit ?? 20) || 20)));
  }
}
