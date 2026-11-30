import { Body, Controller, Get, Put } from '@nestjs/common';

import type { BoardSettings } from '../../../shared/types';
import { SettingsService } from './settings.service';

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  get(): BoardSettings {
    return this.settings.get();
  }

  @Put()
  put(@Body() body: unknown): BoardSettings {
    return this.settings.update(body);
  }
}
