import { Body, Controller, Get, Put, Res } from '@nestjs/common';
import type { Response } from 'express';

import { SETTINGS_SOURCE_HEADER } from '../../../shared/settings';
import type { BoardSettings } from '../../../shared/types';
import { SettingsService } from './settings.service';

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  get(@Res({ passthrough: true }) res: Response): BoardSettings {
    res.setHeader(SETTINGS_SOURCE_HEADER, this.settings.source());
    return this.settings.get();
  }

  @Put()
  async put(@Body() body: unknown, @Res({ passthrough: true }) res: Response): Promise<BoardSettings> {
    const saved = await this.settings.update(body);
    res.setHeader(SETTINGS_SOURCE_HEADER, this.settings.source());
    return saved;
  }
}
