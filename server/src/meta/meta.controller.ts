import { Controller, Get, Inject } from '@nestjs/common';

import type { Meta } from '../../../shared/types';
import { AgentsClient } from '../agents/agents.client';
import { projectsRoot } from '../paths';
import { RegistryService } from '../registry/registry.service';
import { SKILL, type Skill } from '../skill/skill';

@Controller('meta')
export class MetaController {
  constructor(
    @Inject(SKILL) private readonly skill: Skill,
    private readonly registry: RegistryService,
    private readonly agents: AgentsClient
  ) {}

  @Get()
  get(): Meta {
    const registry = this.registry.read();
    return {
      projectsRoot: projectsRoot(),
      agentsUrl: this.agents.config().publicUrl,
      registryCount: registry.readable ? registry.entries.length : null,
      dimensions: [...this.skill.DIMENSIONS],
      scriptDimensions: [...this.skill.SCRIPT_DIMENSIONS],
      bands: this.skill.grade.BANDS.map(([letter, min]) => ({ letter, min }))
    };
  }
}
