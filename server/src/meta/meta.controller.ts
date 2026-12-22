import { Controller, Get, Inject } from '@nestjs/common';

import type { Meta } from '../../../shared/types';
import { projectsRoot } from '../paths';
import { RegistryService } from '../registry/registry.service';
import { SKILL, type Skill } from '../skill/skill';

@Controller('meta')
export class MetaController {
  constructor(
    @Inject(SKILL) private readonly skill: Skill,
    private readonly registry: RegistryService
  ) {}

  @Get()
  get(): Meta {
    return {
      projectsRoot: projectsRoot(),
      registryCount: this.registry.read().entries.length,
      dimensions: [...this.skill.DIMENSIONS],
      scriptDimensions: [...this.skill.SCRIPT_DIMENSIONS],
      bands: this.skill.grade.BANDS.map(([letter, min]) => ({ letter, min }))
    };
  }
}
