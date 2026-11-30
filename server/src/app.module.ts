import { Module } from '@nestjs/common';

import { MetaModule } from './meta/meta.module';
import { RegistryModule } from './registry/registry.module';
import { SettingsModule } from './settings/settings.module';
import { SkillModule } from './skill/skill';
import { clientDistModules } from './static';

@Module({
  imports: [SkillModule, RegistryModule, SettingsModule, MetaModule, ...clientDistModules()]
})
export class AppModule {}
