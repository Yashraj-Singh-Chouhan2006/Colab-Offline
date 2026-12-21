import Fastify from 'fastify';
import {
  ProjectSummary,
  WORKSPACE_SCHEMA_VERSION,
  WorkspaceRole,
  canEdit,
  canManageMembers,
} from '@offlinemesh/shared-types';

const app = Fastify({ logger: true });

// In-memory store for skeleton; replace with PostgreSQL repository layer.
const projects = new Map<string, ProjectSummary>();

app.get('/health', async () => {
  return { status: 'ok', service: 'api', schemaVersion: WORKSPACE_SCHEMA_VERSION };
});

app.get('/api/v1/workspaces', async () => {
  return { workspaces: [] };
});

app.post('/api/v1/workspaces', async (request, reply) => {
  const body = request.body as { name?: string };
  return reply.code(201).send({
    workspaceId: crypto.randomUUID(),
    name: body?.name ?? 'Untitled Workspace',
    createdAt: new Date().toISOString(),
  });
});

app.get('/api/v1/workspaces/:id/members', async (request) => {
  const { id } = request.params as { id: string };
  return { workspaceId: id, members: [] };
});

app.post('/api/v1/workspaces/:id/members', async (request, reply) => {
  const role: WorkspaceRole = 'owner';
  if (!canManageMembers(role)) {
    return reply.code(403).send({ error: 'Forbidden' });
  }
  return reply.code(201).send({ status: 'invited' });
});

app.get('/api/v1/projects', async () => {
  return { projects: Array.from(projects.values()) };
});

app.post('/api/v1/projects', async (request, reply) => {
  const body = request.body as { workspaceId?: string; name?: string };
  const project: ProjectSummary = {
    projectId: crypto.randomUUID(),
    workspaceId: body?.workspaceId ?? crypto.randomUUID(),
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    name: body?.name ?? 'New Project',
    pinnedOffline: false,
    updatedAt: new Date().toISOString(),
  };
  projects.set(project.projectId, project);
  return reply.code(201).send(project);
});

app.get('/api/v1/projects/:id', async (request, reply) => {
  const { id } = request.params as { id: string };
  const project = projects.get(id);
  if (!project) return reply.code(404).send({ error: 'Project not found' });
  return project;
});

app.get('/api/v1/projects/:id/files', async (request) => {
  const { id } = request.params as { id: string };
  return { projectId: id, files: [] };
});

app.post('/api/v1/projects/:id/files', async (request, reply) => {
  const role: WorkspaceRole = 'editor';
  if (!canEdit(role)) return reply.code(403).send({ error: 'Forbidden' });
  return reply.code(201).send({ fileId: crypto.randomUUID() });
});

app.post('/api/v1/projects/:id/export', async (request) => {
  const { id } = request.params as { id: string };
  return { projectId: id, format: 'zip', status: 'not_implemented_in_skeleton' };
});

app.get('/api/v1/conflicts/:id', async (request, reply) => {
  const { id } = request.params as { id: string };
  return reply.code(404).send({ error: `Conflict ${id} not found` });
});

app.patch('/api/v1/conflicts/:id', async (request) => {
  const { id } = request.params as { id: string };
  return { conflictId: id, status: 'resolved' };
});

app.get('/api/v1/projects/:id/checkpoints', async (request) => {
  const { id } = request.params as { id: string };
  return { projectId: id, checkpoints: [] };
});

app.post('/api/v1/projects/:id/checkpoints', async (request, reply) => {
  const { id } = request.params as { id: string };
  return reply.code(201).send({ checkpointId: crypto.randomUUID(), projectId: id });
});

const port = Number(process.env.API_PORT ?? 4000);
app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
