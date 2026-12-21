import { Module } from '@nestjs/common';

import { AgentsModule } from './agents/agents.module';
import { IngestModule } from './coverage/ingest.module';
import { DbModule } from './db/db.module';
import { LaunchesModule } from './launches/launches.module';
import { MetaModule } from './meta/meta.module';
import { RegistryModule } from './registry/registry.module';
import { ReleasesModule } from './releases/releases.module';
import { RowsModule } from './rows/rows.module';
import { SettingsModule } from './settings/settings.module';
import { SkillModule } from './skill/skill';
import { clientDistModules } from './static';

@Module({
  imports: [DbModule, SkillModule, AgentsModule, RegistryModule, RowsModule, LaunchesModule, SettingsModule, MetaModule, ReleasesModule, IngestModule, ...clientDistModules()]
})
export class AppModule {}
