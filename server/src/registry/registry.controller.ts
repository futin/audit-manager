import { Controller, Delete, Get, HttpCode, Param } from '@nestjs/common';

import type { RegistryView } from '../../../shared/types';
import { RegistryService } from './registry.service';

@Controller('registry')
export class RegistryController {
  constructor(private readonly registry: RegistryService) {}

  @Get()
  list(): RegistryView {
    const read = this.registry.read();
    const entries = read.entries.map((e) => ({ ...e, folderFound: this.registry.folderFound(e) }));
    return read.readable ? { readable: true, entries } : { readable: false, cause: read.cause, entries };
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string): Promise<void> {
    return this.registry.remove(id);
  }
}
