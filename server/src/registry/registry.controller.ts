import { Controller, Delete, Get, HttpCode, Param } from '@nestjs/common';

import type { RegistryView } from '../../../shared/types';
import { folderState } from '../records/reader';
import { RegistryService } from './registry.service';

@Controller('registry')
export class RegistryController {
  constructor(private readonly registry: RegistryService) {}

  @Get()
  list(): RegistryView {
    const read = this.registry.read();
    if (!read.readable) return { readable: false, cause: read.cause, entries: [] };
    return { readable: true, entries: read.entries.map((e) => ({ ...e, folder: folderState(e.path) })) };
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string): Promise<void> {
    return this.registry.remove(id);
  }
}
