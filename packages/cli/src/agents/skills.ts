/** Versioned skills shipped with the CLI. Assignment/install comes next. */

export const SKILL_CATALOG_VERSION = 1;

export interface BuiltInSkill {
  readonly id: string;
  readonly version: string;
  readonly label: string;
  readonly description: string;
  readonly requiredTrust: 'read' | 'edits' | 'all';
  readonly tools: readonly string[];
}

export const BUILT_IN_SKILLS: readonly BuiltInSkill[] = Object.freeze([
  { id: 'project-discovery', version: '1.0.0', label: 'Project discovery', description: 'Extract users, constraints, risks, and unknowns from a brief.', requiredTrust: 'read', tools: ['read'] },
  { id: 'fleet-routing', version: '1.0.0', label: 'Fleet routing', description: 'Propose role assignments and dependencies for a project.', requiredTrust: 'read', tools: ['read'] },
  { id: 'lifecycle-planning', version: '1.0.0', label: 'Lifecycle planning', description: 'Turn an approved brief into dependency-aware work items.', requiredTrust: 'edits', tools: ['read', 'mission'] },
  { id: 'ui-design', version: '1.0.0', label: 'UI design', description: 'Design responsive, accessible, polished product interfaces.', requiredTrust: 'edits', tools: ['read', 'write'] },
  { id: 'api-design', version: '1.0.0', label: 'API design', description: 'Design validated contracts, persistence, and failure paths.', requiredTrust: 'edits', tools: ['read', 'write'] },
  { id: 'github-workflows', version: '1.0.0', label: 'GitHub workflows', description: 'Inspect issues, pull requests, CI, and repository state.', requiredTrust: 'read', tools: ['github'] },
  { id: 'threat-modeling', version: '1.0.0', label: 'Threat modeling', description: 'Find security risks and rank remediation by evidence and impact.', requiredTrust: 'read', tools: ['read', 'security-scan'] },
  { id: 'feedback-analysis', version: '1.0.0', label: 'Feedback analysis', description: 'Cluster public feedback with source and confidence metadata.', requiredTrust: 'read', tools: ['network-read'] },
  { id: 'market-research', version: '1.0.0', label: 'Market research', description: 'Compare alternatives and identify evidence-backed differentiation.', requiredTrust: 'read', tools: ['network-read'] },
  { id: 'handoffs', version: '1.0.0', label: 'Handoffs', description: 'Preserve decisions, open questions, and scope ownership across agents.', requiredTrust: 'read', tools: ['coordination'] },
]);

export function builtInSkill(id: string): BuiltInSkill | null {
  return BUILT_IN_SKILLS.find((skill) => skill.id === id) ?? null;
}
