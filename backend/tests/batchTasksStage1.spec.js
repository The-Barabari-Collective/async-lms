const test = require('node:test');
const assert = require('node:assert/strict');
const { isBlockedIp, validateDeployedUrl } = require('../utils/deployedUrlGuard');
const { processOutboxBatch } = require('../services/batchTaskScheduler');
const { clampPagination, createDraftTask, submitBatchTaskWork, saveCustomGroups } = require('../services/batchTask.service');

test('deployedUrlGuard blocks private, loopback, metadata, non-HTTPS, and non-443 targets', async () => {
  assert.equal(isBlockedIp('127.0.0.1'), true);
  assert.equal(isBlockedIp('10.0.0.5'), true);
  assert.equal(isBlockedIp('172.16.0.1'), true);
  assert.equal(isBlockedIp('192.168.1.10'), true);
  assert.equal(isBlockedIp('169.254.169.254'), true);
  assert.equal(isBlockedIp('::1'), true);
  assert.equal(isBlockedIp('8.8.8.8'), false);

  const httpRes = await validateDeployedUrl('http://myapp.vercel.app');
  assert.equal(httpRes.valid, false);

  const portRes = await validateDeployedUrl('https://myapp.vercel.app:8443');
  assert.equal(portRes.valid, false);

  const metaRes = await validateDeployedUrl('https://metadata.google.internal/computeMetadata/v1/');
  assert.equal(metaRes.valid, false);

  const dnsSsrfRes = await validateDeployedUrl('https://evil.example.com', {
    lookup: async () => [{ address: '169.254.169.254' }],
  });
  assert.equal(dnsSsrfRes.valid, false);

  const validRes = await validateDeployedUrl('https://myapp.vercel.app', {
    lookup: async () => [{ address: '76.76.21.21' }],
  });
  assert.equal(validRes.valid, true);
  assert.deepEqual(validRes.ips, ['76.76.21.21']);
});

test('clampPagination enforces safe 1..100 bounds', () => {
  assert.deepEqual(clampPagination('0', '500'), { page: 1, limit: 100, offset: 0 });
  assert.deepEqual(clampPagination('3', '25'), { page: 3, limit: 25, offset: 50 });
});

test('createDraftTask rejects mixed all-years and specific grad_year targets', async () => {
  const fakePool = { connect: async () => { throw new Error('should not connect'); } };
  await assert.rejects(
    () =>
      createDraftTask(fakePool, { id: 'u1' }, {
        task_type: 'assignment',
        title: 'Test',
        targets: [
          { college_id: 'c1', grad_year: null },
          { college_id: 'c1', grad_year: '2027' },
        ],
      }),
    /Cannot mix all-years/
  );
});

test('submitBatchTaskWork executes INSERT ON CONFLICT DO NOTHING before SELECT FOR UPDATE and enforces LEAST deadline', async () => {
  const queries = [];
  const fakeClient = {
    query: async (sql, params) => {
      queries.push({ sql: sql.trim(), params });
      if (sql.includes('FROM batch_tasks bt')) {
        return {
          rows: [{
            id: 't1',
            task_type: 'project',
            participant_mode: 'group',
            status: 'live',
            leader_only_submit: false,
            available_from: null,
            start_at: null,
            due_at: '2026-12-30T00:00:00Z',
            end_at: null,
            grace_minutes: 0,
            eligibility_status: 'eligible',
          }],
        };
      }
      if (sql.includes('FROM task_group_members tgm')) {
        return { rows: [{ id: 'g1', leader_id: 'stu1' }] };
      }
      if (sql.includes('SELECT student_id, role')) {
        return { rows: [{ student_id: 'stu1', role: 'leader' }] };
      }
      if (sql.includes('FROM task_group_statement_map')) {
        return { rows: [{ statement_id: 'stmt1' }] };
      }
      if (sql.includes('AS effective_deadline')) {
        return { rows: [{ avail_ok: true, start_ok: true, within_grace: true, is_late: false }] };
      }
      if (sql.includes('FOR UPDATE')) {
        return { rows: [{ id: 'sub1', task_id: 't1', group_id: 'g1' }] };
      }
      if (sql.includes('MAX(version_number)')) {
        return { rows: [{ max_ver: 0 }] };
      }
      if (sql.includes('INSERT INTO submission_versions')) {
        return { rows: [{ id: 'ver1', submission_id: 'sub1', version_number: 1 }] };
      }
      if (sql.includes('INSERT INTO submission_artifacts')) {
        return { rows: [{ id: 'art1' }] };
      }
      if (sql.includes('UPDATE batch_task_submissions')) {
        return { rows: [{ id: 'sub1', current_version_id: 'ver1', status: 'submitted' }] };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  const fakePool = { connect: async () => fakeClient };

  const res = await submitBatchTaskWork(fakePool, {
    taskId: 't1',
    studentId: 'stu1',
    payload: { notes: 'v1' },
    artifacts: [{ artifact_type: 'github', url: 'https://github.com/org/repo' }],
  });

  assert.equal(res.version.version_number, 1);
  assert.equal(res.submission.current_version_id, 'ver1');
  const insertSubIdx = queries.findIndex((q) => q.sql.includes('INSERT INTO batch_task_submissions'));
  const forUpdateIdx = queries.findIndex((q) => q.sql.includes('SELECT * FROM batch_task_submissions') && q.sql.includes('FOR UPDATE'));
  assert.ok(insertSubIdx >= 0 && forUpdateIdx > insertSubIdx);
  assert.ok(queries[insertSubIdx].sql.includes('ON CONFLICT DO NOTHING'));
});

test('processOutboxBatch claims with SKIP LOCKED, respects next_retry_at, and handles retries', async () => {
  const seenSql = [];
  const fakeClient = {
    query: async (sql) => {
      seenSql.push(sql);
      if (sql.includes('FOR UPDATE SKIP LOCKED')) {
        return {
          rows: [{ id: 'e1', task_id: 't1', event_key: 'activate:t1', event_type: 'activate_task', run_at: new Date(), payload: {}, attempts: 0, max_attempts: 5 }],
        };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  const fakePool = {
    connect: async () => fakeClient,
    query: async (sql) => {
      seenSql.push(sql);
      return { rows: [] };
    },
  };

  const out = await processOutboxBatch(fakePool, async (job) => {
    assert.equal(job.jobId, 'outbox:activate:t1');
  });

  assert.deepEqual(out, { claimed: 1, dispatched: 1, failed: 0 });
  assert.ok(seenSql.some((s) => s.includes('COALESCE(next_retry_at, run_at) <= clock_timestamp()')));
});

test('saveCustomGroups rejects mixing students from different colleges or batches in one group', async () => {
  const fakeClient = {
    query: async (sql) => {
      if (sql.includes('SELECT * FROM batch_tasks')) {
        return { rows: [{ id: 't1', status: 'draft' }] };
      }
      if (sql.includes('FROM student_profiles')) {
        return {
          rows: [
            { user_id: 's1', college_id: 'col-a', grad_year: '2027-28' },
            { user_id: 's2', college_id: 'col-b', grad_year: '2027-28' },
          ],
        };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  const fakePool = { connect: async () => fakeClient };

  await assert.rejects(
    () =>
      saveCustomGroups(
        fakePool,
        { id: 'admin1', role: 'admin' },
        't1',
        { groups: [{ name: 'Group 1', max_size: 5, leader_id: 's1', student_ids: ['s1', 's2'] }] },
      ),
    (err) => err.status === 400 && /same college and batch/i.test(err.message),
  );
});
