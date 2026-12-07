import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFakeN8n } from '../testing/fake-notion.js';
import { N8nApiError, type N8nAdapter } from './adapter.js';
import { deleteN8nObject, deleteWorkflowExecutions } from './purge.js';

describe('n8n: запуски с ошибкой удаляются вместе с процессом', () => {
  it('больше 100 запусков — читаются страницами, пока не кончатся', async () => {
    const n8n = createFakeN8n();
    for (let i = 0; i < 150; i += 1) n8n.executions.set(String(i), 'wf1');
    n8n.executions.set('other', 'wf2');
    assert.equal(await deleteWorkflowExecutions(n8n.adapter, 'wf1'), 150);
    assert.deepEqual([...n8n.executions.keys()], ['other']);
    assert.equal(n8n.calls.filter((call) => call === 'listExecutions wf1').length, 3);
  });

  it('процесса уже нет (404 на список) — успех, удалять нечего', async () => {
    const adapter = {
      async listExecutions() {
        throw new N8nApiError('http_404');
      },
    } as unknown as N8nAdapter;
    assert.equal(await deleteWorkflowExecutions(adapter, 'gone'), 0);
  });

  it('запуски не кончаются — executions_left, процесс не удаляется (останется в очереди)', async () => {
    const calls: string[] = [];
    const adapter = {
      async listExecutions() {
        return [{ id: 'same', workflowId: 'wf1', status: 'error' }];
      },
      async deleteExecution() {},
      async removeWorkflow(id: string) {
        calls.push(`removeWorkflow ${id}`);
      },
    } as unknown as N8nAdapter;
    await assert.rejects(
      deleteN8nObject(adapter, 'workflow', 'wf1'),
      (error: unknown) => error instanceof N8nApiError && error.code === 'executions_left',
    );
    assert.deepEqual(calls, []);
  });

  it('n8n недоступен — ошибка наружу, процесс не тронут', async () => {
    const n8n = createFakeN8n();
    n8n.workflows.set('wf1', { definition: {}, active: true });
    n8n.down = 'unavailable';
    await assert.rejects(deleteN8nObject(n8n.adapter, 'workflow', 'wf1'));
    assert.equal(n8n.workflows.size, 1);
  });
});
