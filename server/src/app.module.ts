import { Module } from '@nestjs/common';

import { MetaModule } from './meta/meta.module';
import { RegistryModule } from './registry/registry.module';
import { ReleasesModule } from './releases/releases.module';
import { RowsModule } from './rows/rows.module';
import { SettingsModule } from './settings/settings.module';
import { SkillModule } from './skill/skill';
import { clientDistModules } from './static';

@Module({
  imports: [SkillModule, RegistryModule, RowsModule, SettingsModule, MetaModule, ReleasesModule, ...clientDistModules()]
})
export class AppModule {}
