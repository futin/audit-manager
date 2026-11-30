import { Module } from '@nestjs/common';

import { SkillModule } from './skill/skill';
import { clientDistModules } from './static';

@Module({
  imports: [SkillModule, ...clientDistModules()]
})
export class AppModule {}
