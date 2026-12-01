import { Controller, Get } from '@nestjs/common';
import type { ReleasesResponse } from 'release-kit';

import { ReleasesService } from './releases.service';

@Controller('releases')
export class ReleasesController {
  constructor(private readonly releases: ReleasesService) {}

  @Get()
  list(): Promise<ReleasesResponse> {
    return this.releases.read();
  }
}
