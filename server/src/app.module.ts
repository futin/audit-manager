import { Module } from '@nestjs/common';

import { AgentsModule } from './agents/agents.module';
import { LaunchesModule } from './launches/launches.module';
import { MetaModule } from './meta/meta.module';
import { RegistryModule } from './registry/registry.module';
import { ReleasesModule } from './releases/releases.module';
import { RowsModule } from './rows/rows.module';
import { SettingsModule } from './settings/settings.module';
import { SkillModule } from './skill/skill';
import { clientDistModules } from './static';

@Module({
  imports: [SkillModule, AgentsModule, RegistryModule, RowsModule, LaunchesModule, SettingsModule, MetaModule, ReleasesModule, ...clientDistModules()]
})
export class AppModule {}
