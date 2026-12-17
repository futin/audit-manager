import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';

import type { RunView } from '../../../shared/types';
import { LaunchesService } from './launches.service';

@Controller('rows')
export class LaunchesController {
  constructor(private readonly launches: LaunchesService) {}

  @Post(':id/launches')
  @HttpCode(200)
  create(@Param('id') id: string, @Body() body: unknown): Promise<{ launchId: string }> {
    return this.launches.create(id, body);
  }

  @Get(':id/live')
  live(@Param('id') id: string): RunView {
    return this.launches.live(id);
  }

  @Post(':id/live/dismiss')
  @HttpCode(204)
  dismiss(@Param('id') id: string, @Body() body: unknown): Promise<void> {
    return this.launches.dismiss(id, body);
  }
}
