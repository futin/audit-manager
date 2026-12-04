import { Controller, Get } from '@nestjs/common';

import type { AgentsHealth } from '../../../shared/types';
import { AgentsClient } from './agents.client';

@Controller('agents')
export class AgentsController {
  constructor(private readonly agents: AgentsClient) {}

  /** The three booleans only: the permission ceiling stays server-side (the launch route's 409 reads it). */
  @Get('health')
  async health(): Promise<AgentsHealth> {
    const { reachable, spawnAvailable, desktopAvailable } = await this.agents.health();
    return { reachable, spawnAvailable, desktopAvailable };
  }
}
