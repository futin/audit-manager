import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, Get, Inject } from '@nestjs/common';

import type { Meta } from '../../../shared/types';
import { projectsRoot } from '../paths';
import { RegistryService } from '../registry/registry.service';
import { REPO_ROOT, SKILL, type Skill } from '../skill/skill';

@Controller('meta')
export class MetaController {
  constructor(
    @Inject(SKILL) private readonly skill: Skill,
    private readonly registry: RegistryService
  ) {}

  @Get()
  get(): Meta {
    const { version } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    return { version, projectsRoot: projectsRoot(), registryCount: this.registry.read().entries.length, dimensions: [...this.skill.DIMENSIONS] };
  }
}
