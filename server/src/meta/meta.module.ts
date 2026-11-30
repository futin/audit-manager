import { Module } from '@nestjs/common';

import { RegistryModule } from '../registry/registry.module';
import { MetaController } from './meta.controller';

@Module({ imports: [RegistryModule], controllers: [MetaController] })
export class MetaModule {}
