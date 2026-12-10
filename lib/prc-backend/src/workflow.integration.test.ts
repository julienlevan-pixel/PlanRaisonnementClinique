import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from 'node:fs/promises';
import { testServices } from "./test-support.js";

test("complete private PRC workflow on disposable PostgreSQL", { skip: !process.env.PRC_TEST_DATABASE_URL }, async t => {
  const { pool, Session, newUser, completeCase, answer, save, createReference } = await testServices();
  t.after(() => pool.end());
  const admin = await newUser("admin");
  const owner = await newUser();
  const other = await newUser();
  const anonymous = new Session();
  // Existing cohorts keep their former grading algorithm after this upgrade.
  const asHistoricalTopTwo = async (launch: any) => {
    await pool.query("UPDATE prc_private.launches SET case_snapshot=jsonb_set(case_snapshot #- '{studentWorkflow,rubric}','{studentWorkflow,scoringVersion}','\"top-two-v1\"'::jsonb) WHERE id=$1", [launch.id]);
    return owner.session.call(`/launches/${launch.id}`);
  };
  let prc: any;
  let panel: any;
  let expert: InstanceType<typeof Session>;
  let student: InstanceType<typeof Session>;
  let draft: InstanceType<typeof Session>;
  let students: any;
  let initialReference: any;
  let studentJoinKey: string;
  let studentParticipantId: string;

  await t.test("new case thresholds, incomplete drafts and legacy codes", async () => {
    const host = await newUser();
    const input = completeCase();
    const draft = await host.session.call('/prcs','POST',{...input, diagnostics:['A',' a ', 'B','C'],observations:input.observations.slice(0,19)},201);
    assert.equal(draft.status,'draft');
    await host.session.call(`/prcs/${draft.id}/launches`,'POST',{role:'panel'},409);
    const complete = await host.session.call(`/prcs/${draft.id}`,'PUT',{...input,version:draft.version},200);
    assert.equal(complete.status,'ready');
    const launch = await host.session.call(`/prcs/${draft.id}/launches`,'POST',{role:'panel'},201);
    assert.match(launch.code,/^[A-Z2-9]{6}$/);
    await anonymous.call(`/join/${launch.code.toLowerCase()}`);
    await pool.query("UPDATE prc_private.prcs SET extended_requirements=false WHERE id=$1",[draft.id]);
    await host.session.call(`/prcs/${draft.id}`,'PUT',{...input,diagnostics:['A','B'],observations:input.observations.slice(0,5),version:complete.version});
    const legacy = await host.session.call(`/prcs/${draft.id}/launches`,'POST',{role:'panel'},201);
    await pool.query("UPDATE prc_private.launches SET code='LEGACY88' WHERE id=$1",[legacy.id]);
    await anonymous.call('/join/legacy88');
  });

  await t.test("synchronous lobby, case presentation and server-authorized opening persist across clients and retries", async () => {
    const item = await owner.session.call('/prcs', 'POST', completeCase(), 201);
    const live = await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'panel', sessionMode: 'synchronous' }, 201);
    assert.equal(live.liveSession.phase, 'lobby');
    const path = `/launches/${live.id}/session`;
    await anonymous.call(path, 'POST', { action: 'present' }, 401);
    await other.session.call(path, 'POST', { action: 'present' }, 404);
    const participant = new Session();
    const second = new Session();
    const joined = await participant.call(`/launches/${live.id}/join`, 'POST', { pseudonym: 'Expert en attente', code: live.code, joinKey: randomUUID() });
    await second.call(`/launches/${live.id}/join`, 'POST', { pseudonym: 'Autre expert en attente', code: live.code, joinKey: randomUUID() });
    assert.equal(joined.joinInfo.scenario, '');
    assert.deepEqual(joined.joinInfo.observations, []);
    assert.deepEqual((await anonymous.call(`/join/${live.code}`)).diagnostics, []);
    const waiting = await participant.call('/participant/state');
    assert.equal(waiting.participantCount, 2);
    assert.equal(waiting.joinInfo.scenario, '');
    assert.equal(JSON.stringify(waiting).includes('Autre expert en attente'), false);
    await participant.call(path, 'POST', { action: 'open' }, 401);
    await participant.call('/participant/response', 'PUT', { ...answer(item), revision: 0, liveSession: { phase: 'answering' } }, 409);
    await participant.call('/participant/submit', 'POST', {}, 409);
    await owner.session.call(path, 'POST', { action: 'open' }, 409);
    await owner.session.call(path, 'POST', { action: 'unknown' }, 400);
    await owner.session.call(path, 'POST', { action: 'present' });
    await owner.session.call(path, 'POST', { action: 'present' });
    const presentation = await participant.call('/participant/state');
    assert.equal(presentation.liveSession.phase, 'case');
    assert.equal(presentation.joinInfo.scenario, item.scenario);
    assert.equal(presentation.joinInfo.observations.length, 20);
    await participant.call('/participant/response', 'PUT', { ...answer(item), revision: 0 }, 409);
    for (const durationMinutes of [0, -1, 181, 1.5, '5'])
      await owner.session.call(path, 'POST', { action: 'open', durationMinutes }, 400);
    const opened = await Promise.all([1, 2].map(() => owner.session.call(path, 'POST', { action: 'open', durationMinutes: 3 })));
    assert.equal(opened[0].liveSession.endsAt, opened[1].liveSession.endsAt);
    assert.equal(Date.parse(opened[0].liveSession.endsAt) - Date.parse(opened[0].liveSession.openedAt), 180000);
    await owner.session.call(path, 'POST', { action: 'present' }, 409);
    assert.equal((await owner.session.call(path, 'POST', { action: 'open', durationMinutes: 5 })).liveSession.endsAt, opened[0].liveSession.endsAt);
    await save(participant, answer(item));
    await participant.call('/participant/submit', 'POST', {});
    const ownResult = await participant.call('/participant/results');
    assert.equal(ownResult.expertPanel, undefined);
    assert.equal((await owner.session.call(`/launches/${live.id}`)).submissionCount, 1);
    // The clock is advisory: expiration neither submits drafts nor closes collection.
    await pool.query("UPDATE prc_private.launches SET reveals=jsonb_set(reveals,'{liveSession,endsAt}',to_jsonb($1::text)) WHERE id=$2", [new Date(Date.now() - 1000).toISOString(), live.id]);
    await save(second, answer(item));
    await owner.session.call(`/launches/${live.id}/close`, 'POST', {});
    await second.call('/participant/submit', 'POST', {}, 409);
    assert.equal((await second.call('/participant/results')).response.state, 'draft');
    await owner.session.call(path, 'POST', { action: 'open' }, 409);
    await owner.session.call(`/launches/${live.id}/reference/generate`, 'POST', { minimumPanelSize: 1 });
    await owner.session.call(`/launches/${live.id}/reference/validate`, 'POST', {});
    const studentLaunch = await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students', deliveryMode: 'synchronous', sessionMode: 'synchronous' }, 201);
    const learner = new Session();
    await learner.call(`/launches/${studentLaunch.id}/join`, 'POST', { pseudonym: 'Étudiant en attente', joinKey: randomUUID() });
    await learner.call('/participant/response', 'PUT', { ...answer(item), revision: 0 }, 409);
    await owner.session.call(`/launches/${studentLaunch.id}/session`, 'POST', { action: 'present' });
    await owner.session.call(`/launches/${studentLaunch.id}/session`, 'POST', { action: 'open' });
    await save(learner, answer(item));
    await learner.call('/participant/submit', 'POST', {});
    assert.equal((await learner.call('/participant/results')).score, null);
    await owner.session.call(`/launches/${studentLaunch.id}/close`, 'POST', {});
    await owner.session.call(`/launches/${studentLaunch.id}/discussion`, 'POST', { action: 'comparison' });
    assert.equal((await learner.call('/participant/results')).studentReview.comparisonVisible, true);
    await owner.session.call(`/launches/${studentLaunch.id}/publish`, 'POST', {});
    const final = await learner.call('/participant/results');
    assert.equal(final.score, 15);
    assert.equal(final.gradeDistribution.gradedCount, 1);
    await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students', deliveryMode: 'asynchronous', sessionMode: 'synchronous' }, 400);
    const autonomous = await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students', deliveryMode: 'asynchronous', sessionMode: 'asynchronous' }, 201);
    assert.equal(autonomous.liveSession, undefined);
    await owner.session.call(`/launches/${autonomous.id}/session`, 'POST', { action: 'present' }, 400);
    const asyncPanel = await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'panel', sessionMode: 'asynchronous' }, 201);
    assert.equal(asyncPanel.deliveryMode, 'asynchronous');
    assert.equal(asyncPanel.liveSession, undefined);
    const asyncExpert = new Session();
    const asyncJoin = await asyncExpert.call(`/launches/${asyncPanel.id}/join`, 'POST', { pseudonym: 'Expert asynchrone', code: asyncPanel.code });
    assert.equal(asyncJoin.joinInfo.deliveryMode, 'asynchronous');
    assert.equal((await asyncExpert.call('/participant/state')).deliveryMode, 'asynchronous');
    await save(asyncExpert, answer(item));
    await asyncExpert.call('/participant/submit', 'POST', {});
    const legacy = await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'panel' }, 201);
    assert.equal(legacy.liveSession, undefined);
  });

  await t.test("closed administration, initial password, ownership and private SQL permissions", async () => {
    await anonymous.call("/teachers", "POST", {}, 401);
    await owner.session.call("/teachers", "GET", undefined, 403);
    const password = "test-initial-password-only";
    const teacher = await admin.session.call("/teachers", "POST", { username: "new-test-teacher", password }, 201);
    const revealPath = `/teachers/${teacher.id}/temporary-password`;
    await anonymous.call(revealPath, "POST", undefined, 401);
    await owner.session.call(revealPath, "POST", undefined, 403);
    assert.deepEqual(await admin.session.call(revealPath, "POST"), { password });
    const accounts = await admin.session.call("/teachers");
    assert.equal(accounts.find((account: { id: string }) => account.id === teacher.id).hasTemporaryPassword, true);
    assert.equal(JSON.stringify(accounts).includes(password), false);
    const encrypted = await pool.query("SELECT temporary_password_ciphertext FROM prc_private.users WHERE id=$1", [teacher.id]);
    assert.notEqual(encrypted.rows[0].temporary_password_ciphertext, password);
    const session = new Session();
    const login = await session.call("/auth/login", "POST", { username: teacher.username, password });
    assert.equal(login.user.mustChangePassword, true);
    await session.call("/prcs", "POST", completeCase(), 403);
    await session.call("/auth/change-password", "POST", { currentPassword: password, newPassword: password }, 400);
    await session.call("/auth/change-password", "POST", { currentPassword: password, newPassword: "new-test-password-only" });
    assert.equal((await session.call("/auth/me")).user.mustChangePassword, false);
    await admin.session.call(revealPath, "POST", undefined, 404);
    const cleared = await pool.query("SELECT temporary_password_ciphertext FROM prc_private.users WHERE id=$1", [teacher.id]);
    assert.equal(cleared.rows[0].temporary_password_ciphertext, null);
    const permissions = await pool.query("SELECT has_schema_privilege('anon','prc_private','USAGE') AS anon, has_schema_privilege('authenticated','prc_private','USAGE') AS authenticated");
    assert.equal(permissions.rows[0].anon, false);
    assert.equal(permissions.rows[0].authenticated, false);
    const publicTables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='prc_private' AND (has_table_privilege('anon',quote_ident(table_schema)||'.'||quote_ident(table_name),'SELECT') OR has_table_privilege('authenticated',quote_ident(table_schema)||'.'||quote_ident(table_name),'SELECT'))");
    assert.equal(publicTables.rowCount, 0);
    const teachers = await admin.session.call("/teachers");
    assert.equal(JSON.stringify(teachers).includes("password_hash"), false);
    prc = await owner.session.call("/prcs", "POST", completeCase(), 201);
    await other.session.call(`/prcs/${prc.id}`, "GET", undefined, 404);
    await anonymous.call(`/prcs/${prc.id}`, "GET", undefined, 401);
    const response = await pool.query("SELECT password_hash FROM prc_private.users WHERE id=$1", [owner.id]);
    assert.match(response.rows[0].password_hash, /^scrypt\$/);
    assert.notEqual(response.rows[0].password_hash, owner.password);
  });

  await t.test('shared cases keep one identity, protect concurrent edits and revoke all delegated session rights', async () => {
    const colleague = await newUser();
    const stranger = await newUser();
    const input = completeCase();
    const item = await owner.session.call('/prcs','POST',input,201);
    const oldPanel = await owner.session.call(`/prcs/${item.id}/launches`,'POST',{role:'panel'},201);
    const count = (await pool.query('SELECT count(*)::int AS n FROM prc_private.prcs')).rows[0].n;
    await colleague.session.call(`/prcs/${item.id}`,'GET',undefined,404);
    await stranger.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username},404);
    await owner.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:'unknown-teacher'},404);
    await owner.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:owner.username},400);
    await owner.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username,manageSessions:'yes'},400);
    await owner.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username.toUpperCase()});
    await owner.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username});
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM prc_private.prcs')).rows[0].n,count);
    const upgrade = await readFile(new URL('../../../docs/UPGRADE_SHARED_PRCS.sql',import.meta.url),'utf8');
    await pool.query(upgrade); await pool.query(upgrade);
    const members = await colleague.session.call(`/prcs/${item.id}/collaborators`);
    assert.equal(members.collaborators.length,1);
    assert.equal(members.canShare,false);
    assert.equal(JSON.stringify(members).includes('password'),false);
    const document = await colleague.session.call(`/prcs/${item.id}`);
    assert.equal(document.id,item.id);
    assert.equal(document.permissions.manageSessions,false);
    assert.equal(document.permissions.share,false);
    assert.deepEqual(document.launches,[]);
    assert.equal(document.workflow.panelLaunchId,null);
    assert.equal((await colleague.session.call('/prcs')).some((row:any)=>row.id===item.id),true);
    for (const suffix of ['', '/results','/projection','/panel-results']) await colleague.session.call(`/launches/${oldPanel.id}${suffix}`,'GET',undefined,404);
    await colleague.session.call(`/prcs/${item.id}/launches`,'POST',{role:'panel'},404);
    await colleague.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:stranger.username},403);
    await colleague.session.call(`/prcs/${item.id}`,'PATCH',{archived:true},404);
    await colleague.session.call(`/prcs/${item.id}`,'PUT',{...input,scenario:'Collaborative edit'},409);
    const edited = await colleague.session.call(`/prcs/${item.id}`,'PUT',{...input,scenario:'Collaborative edit',version:1});
    assert.equal(edited.version,2);
    assert.equal((await owner.session.call(`/prcs/${item.id}`)).scenario,'Collaborative edit');
    assert.equal((await pool.query('SELECT case_snapshot FROM prc_private.launches WHERE id=$1',[oldPanel.id])).rows[0].case_snapshot.scenario,input.scenario);
    const attempts = await Promise.all([
      owner.session.call(`/prcs/${item.id}`,'PUT',{...input,scenario:'Collaborative edit',name:'Owner proposal',version:2},[200,409]),
      colleague.session.call(`/prcs/${item.id}`,'PUT',{...input,scenario:'Collaborative edit',name:'Colleague proposal',version:2},[200,409]),
    ]);
    assert.equal(attempts.filter(row=>row.id===item.id).length,1);
    assert.equal((await owner.session.call(`/prcs/${item.id}`)).version,3);
    await owner.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username,manageSessions:true});
    const current = await colleague.session.call(`/prcs/${item.id}`);
    assert.equal(current.permissions.manageSessions,true);
    const panel = await colleague.session.call(`/prcs/${item.id}/launches`,'POST',{role:'panel'},201);
    assert.equal((await pool.query('SELECT owner_id FROM prc_private.launches WHERE id=$1',[panel.id])).rows[0].owner_id,owner.id);
    const invitation = await colleague.session.call(`/launches/${panel.id}/invitations`,'POST',{name:'Shared expert'},201);
    const expert = new Session();
    await expert.call(`/launches/${panel.id}/join`,'POST',{pseudonym:'Shared expert',invitationToken:new URL(invitation.url).searchParams.get('invite')});
    await save(expert,answer(current)); await expert.call('/participant/submit','POST',{});
    await colleague.session.call(`/launches/${panel.id}/close`,'POST',{});
    await colleague.session.call(`/launches/${panel.id}/panel-results`);
    await colleague.session.call(`/launches/${panel.id}/reference/generate`,'POST',{minimumPanelSize:1});
    await colleague.session.call(`/launches/${panel.id}/reference/validate`,'POST',{});
    const group = await colleague.session.call(`/prcs/${item.id}/launches`,'POST',{role:'students',deliveryMode:'synchronous'},201);
    assert.equal((await colleague.session.call('/workspace/summary')).activeLaunches.some((row:any)=>row.id===group.id),true);
    await owner.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username,manageSessions:false});
    for (const suffix of ['', '/results','/projection']) await colleague.session.call(`/launches/${group.id}${suffix}`,'GET',undefined,404);
    for (const suffix of ['/close','/reveal','/publish','/discussion']) await colleague.session.call(`/launches/${group.id}${suffix}`,'POST',{action:'comparison'},404);
    assert.equal((await colleague.session.call('/workspace/summary')).activeLaunches.some((row:any)=>row.id===group.id),false);
    await owner.session.call(`/prcs/${item.id}/collaborators/${colleague.id}`,'DELETE');
    await colleague.session.call(`/prcs/${item.id}`,'GET',undefined,404);
    await colleague.session.call(`/prcs/${item.id}`,'PUT',{...input,version:3},404);
    assert.equal((await colleague.session.call('/prcs')).some((row:any)=>row.id===item.id),false);
    assert.equal((await owner.session.call(`/launches/${group.id}`)).id,group.id);
    assert.equal((await pool.query("SELECT has_table_privilege('anon','prc_private.prc_collaborators','SELECT') AS readable, has_function_privilege('anon','prc_private.can_access_prc(uuid,uuid,boolean)','EXECUTE') AS executable")).rows[0].readable,false);
    assert.equal((await pool.query("SELECT has_function_privilege('anon','prc_private.can_access_prc(uuid,uuid,boolean)','EXECUTE') AS executable")).rows[0].executable,false);
  });

  await t.test("individual panel invitations allow account-free participation without leaking references", async () => {
    await owner.session.call(`/prcs/${prc.id}/launches`, "POST", { role: "students" }, 409);
    panel = await owner.session.call(`/prcs/${prc.id}/launches`, "POST", { role: "panel" }, 201);
    await anonymous.call(`/launches/${panel.id}/join`, "POST", { pseudonym: "Uninvited", role: "panel" }, [400, 403]);
    const invitation = await owner.session.call(`/launches/${panel.id}/invitations`, "POST", { name: "Expert test" }, 201);
    expert = new Session();
    const token = new URL(invitation.url).searchParams.get("invite");
    const joined = await expert.call(`/launches/${panel.id}/join`, "POST", { pseudonym: "Expert test", invitationToken: token });
    const resumedExpert = await new Session().call(`/launches/${panel.id}/join`, "POST", { pseudonym: "Replay", invitationToken: token });
    assert.equal(resumedExpert.participantId, joined.participantId);
    assert.equal(joined.joinInfo.role, "panel");
    assert.equal(JSON.stringify(joined).includes('"distributions"'), false);
    assert.equal(JSON.stringify(joined).includes('"score"'), false);
    await expert.call("/teachers", "GET", undefined, 401);
    await expert.call(`/launches/${panel.id}/panel-results`, "GET", undefined, 409);
    await owner.session.call(`/launches/${panel.id}/reference/generate`, "POST", { minimumPanelSize: 1 }, 409);
    const valid = answer(prc);
    await save(expert, { ...valid, alternativeDiagnosticId: valid.mainDiagnosticId }).then(() => assert.fail("Duplicate diagnoses accepted"), error => assert.match(error.message, /HTTP 400/));
    await save(expert, { ...valid, mainChoices: prc.observations.slice(0, 6).map((o: any) => ({ observationId: o.id, sign: "+" })) }).then(() => assert.fail("Six choices accepted"), error => assert.match(error.message, /HTTP 400/));
    await save(expert, { ...valid, mainChoices: [{ observationId: prc.observations[0].id }] }).then(() => assert.fail("Unsigned choice accepted"), error => assert.match(error.message, /HTTP 400/));
    await save(expert, valid);
    await expert.call("/participant/submit", "POST", {});
    await expert.call("/participant/submit", "POST", {});
    await expert.call("/participant/response", "PUT", valid, 409);
  });

  await t.test("shared panel code admits distinct experts, retries safely and stops admission on close", async () => {
    const launch = await owner.session.call(`/prcs/${prc.id}/launches`, "POST", { role: "panel" }, 201);
    const info = await anonymous.call(`/join/${launch.code.toLowerCase()}`);
    assert.equal(info.launchId, launch.id);
    await new Session().call(`/launches/${launch.id}/join`, "POST", { pseudonym: "Expert", code: "WRONG" }, 403);
    await new Session().call(`/launches/${launch.id}/join`, "POST", { pseudonym: "Expert", code: launch.code, invitationToken: "invalid-invitation" }, 403);
    const expertSession = new Session();
    const input = { pseudonym: "Même nom", code: launch.code.toLowerCase(), joinKey: randomUUID(), role: "teacher" };
    const [joined, retry] = await Promise.all([
      expertSession.call(`/launches/${launch.id}/join`, "POST", input),
      new Session().call(`/launches/${launch.id}/join`, "POST", input),
    ]);
    assert.equal(joined.participantId, retry.participantId);
    assert.equal(joined.joinInfo.role, "panel");
    const second = await new Session().call(`/launches/${launch.id}/join`, "POST", { pseudonym: input.pseudonym, code: launch.code, joinKey: randomUUID() });
    assert.notEqual(second.participantId, joined.participantId);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM prc_private.participants WHERE launch_id=$1", [launch.id])).rows[0].n, 2);
    await expertSession.call("/teachers", "GET", undefined, 401);
    await expertSession.call(`/launches/${launch.id}/close`, "POST", {}, 401);
    await expertSession.call(`/launches/${launch.id}/panel-results`, "GET", undefined, 409);
    assert.deepEqual((await expertSession.call("/participant/results")).panel, {});
    await save(expertSession, answer(prc));
    await expertSession.call("/participant/submit", "POST", {});
    await owner.session.call(`/launches/${launch.id}/close`, "POST", {});
    await new Session().call(`/launches/${launch.id}/join`, "POST", { pseudonym: "Late", code: launch.code, joinKey: randomUUID() }, 409);
    const resumed = await new Session().call(`/launches/${launch.id}/join`, "POST", input);
    assert.equal(resumed.participantId, joined.participantId);
    assert.equal(resumed.response.state, "submitted");
  });

  await t.test("duplicate acknowledgements and a racing closure reconcile to the frozen snapshot", async () => {
    const item = await owner.session.call("/prcs", "POST", completeCase(), 201);
    const launch = await owner.session.call(`/prcs/${item.id}/launches`, "POST", { role: "panel" }, 201);
    const pair = [new Session(), new Session()];
    for (const [index, participant] of pair.entries()) {
      await participant.call(`/launches/${launch.id}/join`, "POST", {code: launch.code, pseudonym: "Fictif " + index});
      await save(participant, answer(item));
    }
    const input = { launchId:launch.id, expectedRevision:1 };
    const [first, duplicate] = await Promise.all(pair.map(() => pair[0].call("/participant/submit","POST",input)));
    assert.deepEqual(first,duplicate);
    const [raced] = await Promise.all([
      pair[1].call("/participant/submit","POST",input,[200,409]),
      owner.session.call(`/launches/${launch.id}/close`,"POST",{}),
    ]);
    const expected = raced.state === "submitted" ? 2 : 1;
    const snapshot = (await pool.query("SELECT aggregate_snapshot FROM prc_private.launches WHERE id=$1",[launch.id])).rows[0].aggregate_snapshot;
    assert.equal(snapshot.totalSubmissions,expected);
    const terminal = await Promise.all(pair.map(participant => participant.call("/participant/response")));
    assert.equal(terminal.filter(copy => copy.response.state === "submitted").length,expected);
  });

  await t.test("expert points survive revision changes and experts see anonymous totals only after closure", async () => {
    const launch = await owner.session.call(`/prcs/${prc.id}/launches`, "POST", { role: "panel" }, 201);
    const first = new Session(), second = new Session();
    await first.call(`/launches/${launch.id}/join`, "POST", { pseudonym: "Private expert A", code: launch.code });
    await second.call(`/launches/${launch.id}/join`, "POST", { pseudonym: "Private expert B", code: launch.code });
    const initial = answer(prc);
    await first.call("/participant/response", "PUT", { ...initial, revision: 0 });
    await first.call("/participant/submit", "POST", {}, 400);
    for (const points of [0, 4, 1.5, "3"]) {
      await first.call("/participant/response", "PUT", { ...initial, mainChoices: [{ ...initial.mainChoices[0], points }], revision: 1 }, 400);
    }
    const weighted = { ...initial,
      mainChoices: initial.mainChoices.map((choice: any) => ({ ...choice, points: 2 })),
      alternativeChoices: initial.alternativeChoices.map((choice: any) => ({ ...choice, points: 1 })),
    };
    await save(first, weighted);
    const revision = (await first.call("/participant/response")).response.revision;
    weighted.mainChoices[0].points = 3;
    await save(first, weighted);
    const saved = (await first.call("/participant/response")).response;
    assert.equal(saved.revision, revision + 1);
    assert.equal(saved.mainChoices[0].points, 3);
    await first.call("/participant/response", "PUT", { ...weighted, mainChoices: weighted.mainChoices.map((choice: any) => ({ ...choice, points: 1 })), revision }, 409);
    assert.equal((await second.call("/participant/results")).expertPanel, undefined);
    await first.call("/participant/submit", "POST", { expectedRevision: saved.revision });
    const one = await first.call("/participant/results");
    assert.equal(one.expertPanel, undefined);
    assert.deepEqual(one.panel, {});
    assert.equal(one.score, null);
    const other = { ...weighted, mainChoices: weighted.mainChoices.map((choice: any, i: number) => ({ ...choice, sign: i === 0 ? "-" : "+", points: 2 })) };
    await save(second, other);
    assert.equal((await second.call("/participant/results")).expertPanel, undefined);
    await second.call("/participant/submit", "POST", {});
    assert.equal((await first.call("/participant/results")).expertPanel, undefined);
    await owner.session.call(`/launches/${launch.id}/close`, "POST", {});
    const two = await first.call("/participant/results");
    assert.equal(two.expertPanel.totalSubmissions, 2);
    assert.equal(JSON.stringify(two.expertPanel).includes("Private expert"), false);
    assert.equal(JSON.stringify(two.expertPanel).includes("participantId"), false);
    const distribution = two.expertPanel.distributions.find((row: any) => row.role === "main" && row.diagnosticId === weighted.mainDiagnosticId);
    const observation = distribution.observations.find((row: any) => row.observationId === weighted.mainChoices[0].observationId);
    assert.equal(observation.positive, 1);
    assert.equal(observation.negative, 1);
    assert.equal(observation.positivePoints, 3);
    assert.equal(observation.negativePoints, 2);
    assert.equal(distribution.ceiling, 19);
    const closed = await first.call("/participant/results");
    assert.equal(closed.expertPanel.totalSubmissions, 2);
    assert.deepEqual(closed.expertPanel.distributions, two.expertPanel.distributions);
    const reference = await owner.session.call(`/launches/${launch.id}/reference/generate`, "POST", { minimumPanelSize: 2 });
    assert.equal(reference.scoring.version, "V2");
    await owner.session.call(`/launches/${launch.id}/reference/validate`, "POST", {});
    const studentLaunch = await owner.session.call(`/prcs/${prc.id}/launches`, "POST", { role: "students" }, 201);
    const weightedStudent = new Session();
    await weightedStudent.call(`/launches/${studentLaunch.id}/join`, "POST", { pseudonym: "Weighted grade" });
    await save(weightedStudent, answer(prc, false, 1));
    await weightedStudent.call("/participant/submit", "POST", {});
    await owner.session.call(`/launches/${studentLaunch.id}/close`, "POST", {});
    await owner.session.call(`/launches/${studentLaunch.id}/publish`, "POST", {});
    const graded = await weightedStudent.call("/participant/results");
    assert.equal(graded.components.main.raw, 3);
    assert.equal(graded.components.main.ceiling, 19);
    assert.equal(graded.components.alternative.raw, 2);
    assert.equal(graded.components.alternative.ceiling, 10);
    assert.equal(graded.score, Math.round((4 + 8 * 3 / 19 + 8 * 2 / 10) * 100) / 100);
  });

  await t.test("reference retains minorities, excludes drafts and becomes immutable", async () => {
    for (let i = 0; i < 2; i++) {
      const invitation = await owner.session.call(`/launches/${panel.id}/invitations`, "POST", { name: `Other expert ${i}` }, 201);
      const participant = new Session();
      await participant.call(`/launches/${panel.id}/join`, "POST", { pseudonym: `Other expert ${i}`, invitationToken: new URL(invitation.url).searchParams.get("invite") });
      await save(participant, answer(prc, true));
      if (i === 0) await participant.call("/participant/submit", "POST", {});
    }
    await owner.session.call(`/launches/${panel.id}/close`, "POST", {});
    await owner.session.call(`/launches/${panel.id}/reference/generate`, "POST", { minimumPanelSize: 3 }, 409);
    const reference = await owner.session.call(`/launches/${panel.id}/reference/generate`, "POST", { minimumPanelSize: 2 });
    assert.equal(reference.panelSize, 2);
    const minority = reference.distributions.find((row: any) => row.role === "main" && row.diagnosticId === prc.diagnostics[2].id);
    assert.equal(minority.expertCount, 1);
    assert.equal(minority.observations[0].negative, 1);
    await owner.session.call(`/launches/${panel.id}/reference/validate`, "POST", { explanation: "Reference test explanation" });
    initialReference = (await pool.query("SELECT snapshot FROM prc_private.references WHERE launch_id=$1", [panel.id])).rows[0].snapshot;
    await owner.session.call(`/launches/${panel.id}/reference/generate`, "POST", { minimumPanelSize: 1 }, 409);
    await expert.call(`/launches/${panel.id}/panel-results`, "GET", undefined, 403);
    await owner.session.call(`/launches/${panel.id}/reveal`, "POST", { reference: true });
    assert.equal((await expert.call(`/launches/${panel.id}/panel-results`)).totalSubmissions, 2);
    const expertResults = await expert.call("/participant/results");
    assert.equal(expertResults.score, null);
  });

  await t.test("guided synchronous discussion reveals only the chosen stage, compares counts and gives private partial scores", async () => {
    const item = await owner.session.call('/prcs', 'POST', { ...completeCase(), diagnostics: ['A', 'B', 'C', 'D', 'E'] }, 201);
    await createReference(owner.session, item, 2);
    const launch = await asHistoricalTopTwo(await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students', deliveryMode: 'synchronous' }, 201));
    assert.equal(launch.guidedReview, true);
    const a = new Session(), b = new Session(), unsent = new Session();
    for (const session of [a, b, unsent]) await session.call(`/launches/${launch.id}/join`, 'POST', { pseudonym: 'Private student' });
    const first = { ...answer(item), alternativeDiagnosticId: item.diagnostics[3].id };
    await save(a, first);
    await a.call('/participant/submit', 'POST', {});
    const second = { mainDiagnosticId: item.diagnostics[1].id, alternativeDiagnosticId: item.diagnostics[0].id,
      mainChoices: answer(item).alternativeChoices, alternativeChoices: answer(item).mainChoices };
    await save(b, second);
    await b.call('/participant/submit', 'POST', {});
    assert.equal((await a.call('/participant/results')).studentReview, undefined);
    await owner.session.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'comparison' }, 409);
    await owner.session.call(`/launches/${launch.id}/close`, 'POST', {});
    await other.session.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'comparison' }, 404);
    await a.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'comparison' }, 401);
    const hidden = await a.call('/participant/results');
    assert.equal(hidden.score, null);
    assert.equal(hidden.studentReview.comparisonVisible, false);
    assert.equal(hidden.studentReview.choiceHistograms,undefined);
    assert.deepEqual(hidden.studentReview.corrections, []);
    await owner.session.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'diagnostic', diagnosticId: item.diagnostics[1].id }, 409);
    await owner.session.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'comparison' });
    await owner.session.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'diagnostic', diagnosticId: 'invalid' }, 400);
    const comparison = (await a.call('/participant/results')).studentReview;
    assert.equal(comparison.comparison.length, 3);
    assert.ok(comparison.comparison.every((row:any)=>row.panelCount>0));
    assert.deepEqual(comparison.choiceHistograms.main.map((row:any)=>row.diagnosticId),[item.diagnostics[0].id,item.diagnostics[2].id]);
    assert.deepEqual(comparison.choiceHistograms.alternative.map((row:any)=>row.diagnosticId),[item.diagnostics[1].id]);
    assert.ok([...comparison.choiceHistograms.main,...comparison.choiceHistograms.alternative].every((row:any)=>row.observations.length===0));
    await owner.session.call(`/launches/${launch.id}/discussion`,'POST',{action:'diagnostic',diagnosticId:item.diagnostics[3].id},400);
    assert.equal(comparison.comparison[0].diagnosticId, item.diagnostics[1].id);
    assert.equal(comparison.comparison[0].panelPercent, 100);
    assert.equal(comparison.comparison[0].studentPercent, 50);
    assert.equal(comparison.comparison[0].studentTotal, 2);
    assert.deepEqual(comparison.corrections, []);
    const privateChoices=await owner.session.call(`/launches/${launch.id}/choice-analysis`);
    const unsupported=privateChoices.alternative.find((row:any)=>row.diagnosticId===item.diagnostics[3].id);
    assert.equal(unsupported.count,1);assert.equal(unsupported.panelCount,0);

    await owner.session.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'diagnostic', diagnosticId: item.diagnostics[1].id });
    const notChosen = await a.call('/participant/results');
    assert.equal(notChosen.studentReview.corrections.length, 1);
    assert.equal(notChosen.studentReview.corrections[0].selectedRole, null);
    assert.equal(notChosen.studentReview.corrections[0].score, null);
    const chosen = (await b.call('/participant/results')).studentReview.corrections[0];
    assert.equal(chosen.selectedRole, 'main');
    assert.equal(chosen.score, 10); // Experts chose B as alternative: credit is diagnostic-specific.
    assert.equal(chosen.observations.length, 20);
    const projection = await owner.session.call(`/launches/${launch.id}/projection`);
    assert.equal(projection.discussion.corrections.length, 1);
    assert.equal(projection.discussion.choiceHistograms.alternative[0].observations.length,20);
    assert.ok(projection.discussion.choiceHistograms.main.every((row:any)=>row.observations.length===0));
    assert.deepEqual(projection.discussion.choiceHistograms,notChosen.studentReview.choiceHistograms);
    assert.equal(projection.discussion.corrections[0].score, undefined);
    assert.equal(projection.discussion.corrections[0].observations[0].studentSign, undefined);
    assert.equal(JSON.stringify(projection).includes('Private student'), false);
    await Promise.all([0, 2].map(i => owner.session.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'diagnostic', diagnosticId: item.diagnostics[i].id })));
    const stages = (await owner.session.call(`/launches/${launch.id}`)).reveals.correctedDiagnosticIds;
    assert.equal(new Set(stages).size, 3);
    const partial = await a.call('/participant/results');
    assert.equal(partial.score, null);
    assert.equal(partial.studentReview.corrections.find((row:any)=>row.diagnosticId===item.diagnostics[3].id),undefined);
    assert.equal(partial.response.alternativeDiagnosticId,item.diagnostics[3].id);
    assert.deepEqual(partial.components, {});
    await owner.session.call(`/launches/${launch.id}/publish`, 'POST', {});
    const published = await a.call('/participant/results');
    assert.equal(published.score, 10);
    assert.equal(published.studentReview.corrections.length, 3);
    const finalCharts=await owner.session.call(`/launches/${launch.id}/choice-analysis`);
    for(const role of ['main','alternative'])for(const row of published.studentReview.choiceHistograms[role])
      assert.deepEqual(row,finalCharts[role].find((candidate:any)=>candidate.diagnosticId===row.diagnosticId));

    assert.equal(published.components.alternativeDiagnosis,0);
    assert.equal(published.components.alternativeJustification,0);
    assert.equal((await unsent.call('/participant/results')).score, null);
  });

  await t.test("asynchronous students get only their own two corrections immediately and drafts stay ungraded", async () => {
    const item = await owner.session.call('/prcs', 'POST', { ...completeCase(), diagnostics: ['A', 'B', 'C', 'D', 'E'] }, 201);
    await createReference(owner.session, item, 2);
    await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students', deliveryMode: 'invalid' }, 400);
    const launch = await asHistoricalTopTwo(await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students', deliveryMode: 'asynchronous' }, 201));
    const a = new Session(), unsent = new Session();
    await a.call(`/launches/${launch.id}/join`, 'POST', { pseudonym: 'Async student' });
    await unsent.call(`/launches/${launch.id}/join`, 'POST', { pseudonym: 'Other student' });
    assert.equal((await a.call('/participant/response')).joinInfo.requiredChoices, 5);
    await save(a, answer(item, false, 4));
    await a.call('/participant/submit', 'POST', {}, 400);
    assert.equal((await a.call('/participant/results')).studentReview, undefined);
    await save(a, { ...answer(item), alternativeDiagnosticId: item.diagnostics[4].id });
    await a.call('/participant/submit', 'POST', {});
    const result = await a.call('/participant/results');
    assert.equal(result.status, 'open');
    assert.equal(result.published, true);
    assert.equal(result.score, 10);
    assert.equal((await a.call('/participant/state')).published, true);
    assert.equal(result.studentReview.corrections.length, 2);
    assert.equal(result.studentReview.choiceHistograms,undefined);
    assert.deepEqual(result.studentReview.comparison, []);
    assert.deepEqual(result.class, {});
    assert.deepEqual(result.panel, {});
    assert.equal(result.gradeDistribution, undefined);
    assert.equal(JSON.stringify(result).includes('Other student'), false);
    await owner.session.call(`/launches/${launch.id}/discussion`, 'POST', { action: 'comparison' }, 400);
    await owner.session.call(`/launches/${launch.id}/close`, 'POST', {});
    const draftResult = await unsent.call('/participant/results');
    assert.equal(draftResult.score, null);
    assert.equal(draftResult.studentReview, undefined);
    assert.equal((await a.call('/participant/results')).score, 10);
    assert.equal((await a.call('/participant/results')).gradeDistribution, undefined);
    await owner.session.call(`/launches/${launch.id}/publish`, 'POST', {});
    assert.equal((await a.call('/participant/results')).gradeDistribution.gradedCount, 1);
    assert.equal((await unsent.call('/participant/results')).gradeDistribution.excludedCount, 1);
  });

  await t.test('new maximum, partial minority credit and anonymous group distributions respect publication and historical rules', async () => {
    const item = await owner.session.call('/prcs', 'POST', { ...completeCase(), diagnostics: ['A', 'B', 'C', 'D', 'E'] }, 201);
    const panel = await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'panel' }, 201);
    for (let i = 0; i < 4; i++) {
      const expert = new Session();
      await expert.call(`/launches/${panel.id}/join`, 'POST', { pseudonym: `Expert maximum ${i}`, code: panel.code });
      await save(expert, { ...answer(item), mainDiagnosticId: item.diagnostics[i === 3 ? 2 : 0].id });
      await expert.call('/participant/submit', 'POST', {});
    }
    await owner.session.call(`/launches/${panel.id}/close`, 'POST', {});
    await owner.session.call(`/launches/${panel.id}/reference/generate`, 'POST', { minimumPanelSize: 4 });
    await owner.session.call(`/launches/${panel.id}/reference/validate`, 'POST', {});
    const launch = await asHistoricalTopTwo(await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students', deliveryMode: 'synchronous', scoringVersion: 'legacy' }, 201));
    assert.equal(launch.scoringVersion, 'top-two-v1');
    const people = [new Session(), new Session(), new Session(), new Session()];
    for (const [i, person] of people.entries()) await person.call(`/launches/${launch.id}/join`, 'POST', { pseudonym: `Nom confidentiel ${i}`, code: launch.code });
    for (const [i, person] of people.slice(0, 3).entries()) {
      const response = i === 0 ? answer(item) : i === 1 ? { ...answer(item), mainDiagnosticId: item.diagnostics[2].id } : { ...answer(item), mainDiagnosticId: item.diagnostics[3].id, alternativeDiagnosticId: item.diagnostics[4].id };
      await save(person, response);
      await person.call('/participant/submit', 'POST', { scoringVersion: 'legacy' });
    }
    assert.equal((await owner.session.call(`/launches/${launch.id}/results`)).gradeDistribution, undefined);
    await owner.session.call(`/launches/${launch.id}/close`, 'POST', {});
    const preview = await owner.session.call(`/launches/${launch.id}/results`);
    assert.deepEqual(preview.participants.map((p: any) => p.score), [20, 18.67, 0, null]);
    assert.equal(preview.gradeDistribution.maximum, 20);
    assert.equal(preview.gradeDistribution.gradedCount, 3);
    assert.equal(preview.gradeDistribution.excludedCount, 1);
    assert.equal(preview.gradeDistribution.median, 18.67);
    assert.equal(preview.gradeDistribution.bins[0].count, 1);
    assert.equal(preview.gradeDistribution.bins[9].count, 2);
    assert.equal((await people[0].call('/participant/results')).gradeDistribution, undefined);
    assert.equal((await owner.session.call(`/launches/${launch.id}/projection`)).gradeDistribution, undefined);
    await people[0].call(`/launches/${launch.id}/results`, 'GET', undefined, 401);
    await owner.session.call(`/launches/${launch.id}/publish`, 'POST', {});
    const best = await people[0].call('/participant/results');
    assert.equal(best.score, 20);
    assert.equal(best.case.scoringVersion, 'top-two-v1');
    const minority = await people[1].call('/participant/results');
    assert.equal(minority.score, 18.67);
    const detail = minority.studentReview.corrections.find((row: any) => row.diagnosticId === item.diagnostics[2].id);
    assert.equal(detail.topDiagnosis, false);
    assert.equal(detail.diagnosisScore, 0.67);
    assert.equal(detail.justificationScore, 8);
    assert.equal(detail.observations.filter((row: any) => row.topClinical).length, 5);
    assert.equal(detail.observations.filter((row: any) => row.studentSign).reduce((n: number, row: any) => n + row.earnedScorePoints, 0), 8);
    assert.equal((await people[2].call('/participant/results')).score, 0);
    const unsent = await people[3].call('/participant/results');
    assert.equal(unsent.score, null);
    for (const person of people) {
      const result = await person.call('/participant/results');
      assert.deepEqual(result.gradeDistribution, preview.gradeDistribution);
      assert.equal(JSON.stringify(result).includes('Nom confidentiel'), false);
      assert.equal('participants' in result, false);
    }
    const projection = await owner.session.call(`/launches/${launch.id}/projection`);
    assert.deepEqual(projection.gradeDistribution, preview.gradeDistribution);
    assert.equal(JSON.stringify(projection).includes('Nom confidentiel'), false);

    // Simulate a group already created before this scoring version existed.
    const historical = await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students', deliveryMode: 'asynchronous' }, 201);
    await pool.query("UPDATE prc_private.launches SET case_snapshot=case_snapshot #- '{studentWorkflow,scoringVersion}' #- '{studentWorkflow,rubric}' WHERE id=$1", [historical.id]);
    const legacy = new Session();
    await legacy.call(`/launches/${historical.id}/join`, 'POST', { pseudonym: 'Ancienne règle', code: historical.code });
    await save(legacy, { ...answer(item), mainDiagnosticId: item.diagnostics[2].id });
    await legacy.call('/participant/submit', 'POST', {});
    assert.equal((await legacy.call('/participant/results')).score, 20);
    assert.equal((await people[1].call('/participant/results')).score, 18.67);
  });

  await t.test('professor-customized rubric defaults to 15, validates edits, freezes every cohort and never leaks answers before submission', async () => {
    const item=await owner.session.call('/prcs','POST',{...completeCase(),diagnostics:['A','B','C','D']},201);
    const panel=await owner.session.call(`/prcs/${item.id}/launches`,'POST',{role:'panel'},201);
    for(let i=0;i<4;i++){
      const expert=new Session();
      await expert.call(`/launches/${panel.id}/join`,'POST',{pseudonym:`Expert barème ${i}`,code:panel.code});
      await save(expert,{...answer(item),mainDiagnosticId:item.diagnostics[i===3?2:0].id});
      await expert.call('/participant/submit','POST',{});
    }
    await owner.session.call(`/launches/${panel.id}/close`,'POST',{});
    const generated=await owner.session.call(`/launches/${panel.id}/reference/generate`,'POST',{minimumPanelSize:4});
    assert.deepEqual(generated.rubric.diagnostics.map((row:any)=>row.mainPoints),[1,3,1,0]);
    assert.deepEqual(generated.rubric.diagnostics.map((row:any)=>row.alternativePoints),[2,2,2,0]);
    await owner.session.call(`/launches/${panel.id}/reference/validate`,'POST',{});
    // Older installations can lack both the rubric and the redundant case in the reference.
    await pool.query("UPDATE prc_private.references SET snapshot=snapshot - 'rubric' - 'case' WHERE launch_id=$1",[panel.id]);
    assert.deepEqual((await owner.session.call(`/launches/${panel.id}`)).reference.rubric,generated.rubric);
    const before=(await pool.query('SELECT snapshot FROM prc_private.references WHERE launch_id=$1',[panel.id])).rows[0].snapshot;
    const edited=structuredClone(generated.rubric);
    edited.diagnostics[1].mainPoints=4;
    edited.diagnostics[0].observations[0].positivePoints=.5;
    await anonymous.call(`/launches/${panel.id}/reference/rubric`,'PUT',{revision:1,rubric:edited},401);
    await other.session.call(`/launches/${panel.id}/reference/rubric`,'PUT',{revision:1,rubric:edited},404);
    const invalid=structuredClone(edited);invalid.diagnostics[0].observations[0].positivePoints=-1;
    await owner.session.call(`/launches/${panel.id}/reference/rubric`,'PUT',{revision:1,rubric:invalid},400);
    const stored=await owner.session.call(`/launches/${panel.id}/reference/rubric`,'PUT',{revision:1,rubric:edited});
    assert.equal(stored.status,'validated');assert.equal(stored.rubric.revision,2);
    await owner.session.call(`/launches/${panel.id}/reference/rubric`,'PUT',{revision:1,rubric:edited},409);
    const after=(await pool.query('SELECT snapshot FROM prc_private.references WHERE launch_id=$1',[panel.id])).rows[0].snapshot;
    for(const key of ['diagnostics','distributions','case','scoring'])assert.deepEqual(after[key],before[key]);
    const launch=await owner.session.call(`/prcs/${item.id}/launches`,'POST',{role:'students',deliveryMode:'asynchronous'},201);
    assert.equal(launch.scoringVersion,'custom-rubric-v1');assert.equal(launch.grading.maximum,16);assert.equal(launch.grading.attainableMaximum,16);
    const first=new Session(),late=new Session();
    for(const session of [first,late]){
      const joined=await session.call(`/launches/${launch.id}/join`,'POST',{pseudonym:'Étudiant barème',code:launch.code});
      assert.equal(JSON.stringify(joined.joinInfo).includes('positivePoints'),false);
      assert.equal('rubric' in joined.joinInfo,false);
    }
    await first.call(`/launches/${panel.id}/reference/rubric`,'PUT',{revision:2,rubric:edited},401);
    const response={mainDiagnosticId:item.diagnostics[1].id,alternativeDiagnosticId:item.diagnostics[0].id,mainChoices:answer(item).alternativeChoices,alternativeChoices:answer(item).mainChoices};
    await save(first,response);await first.call('/participant/submit','POST',{rubric:generated.rubric});
    const result=await first.call('/participant/results');
    assert.equal(result.score,15.5);assert.equal(result.case.grading.maximum,16);
    assert.equal(result.studentReview.corrections[0].diagnosisScore,4);
    const a=result.studentReview.corrections.find((row:any)=>row.diagnosticId===item.diagnostics[0].id);
    assert.equal(a.justificationScore,4.5);assert.equal(a.observations[0].positiveScorePoints,.5);
    const revised=structuredClone(stored.rubric);revised.diagnostics[1].mainPoints=5;revised.diagnostics[0].observations[0].positivePoints=1;
    await owner.session.call(`/launches/${panel.id}/reference/rubric`,'PUT',{revision:2,rubric:revised});
    await save(late,response);await late.call('/participant/submit','POST',{});
    assert.equal((await late.call('/participant/results')).score,15.5);
    assert.equal((await first.call('/participant/results')).score,15.5);
    const next=await owner.session.call(`/prcs/${item.id}/launches`,'POST',{role:'students',deliveryMode:'asynchronous'},201);
    assert.equal(next.grading.maximum,17);assert.equal(next.grading.rubricRevision,3);
    const newStudent=new Session();await newStudent.call(`/launches/${next.id}/join`,'POST',{pseudonym:'Nouveau groupe',code:next.code});
    await save(newStudent,response);await newStudent.call('/participant/submit','POST',{});
    assert.equal((await newStudent.call('/participant/results')).score,17);
    await owner.session.call(`/launches/${launch.id}/close`,'POST',{});await owner.session.call(`/launches/${launch.id}/publish`,'POST',{});
    assert.equal((await first.call('/participant/results')).gradeDistribution.maximum,16);
    assert.equal((await first.call('/participant/results')).gradeDistribution.gradedCount,2);
    assert.equal((await first.call('/participant/results')).gradeDistribution.average,15.5);
  });

  await t.test("drafts survive refresh and stale saves cannot overwrite a later revision", async () => {
    students = await owner.session.call(`/prcs/${prc.id}/launches`, "POST", { role: "students" }, 201);
    student = new Session();
    draft = new Session();
    studentJoinKey = randomUUID();
    const joinInput = { pseudonym: "Student submitted", role: "panel", joinKey: studentJoinKey };
    const joins = await Promise.all([
      student.call(`/launches/${students.id}/join`, "POST", joinInput),
      new Session().call(`/launches/${students.id}/join`, "POST", joinInput),
    ]);
    assert.equal(joins[0].participantId, joins[1].participantId);
    studentParticipantId = joins[0].participantId;
    const pseudonymOnly = await new Session().call(`/launches/${students.id}/join`, "POST", { pseudonym: "Student submitted" });
    assert.notEqual(pseudonymOnly.participantId, studentParticipantId);
    await draft.call(`/launches/${students.id}/join`, "POST", { pseudonym: "Student draft" });
    assert.equal((await student.call("/participant/response")).joinInfo.role, "students");
    const first = await student.call("/participant/response", "PUT", { ...answer(prc, false, 1), revision: 0 });
    assert.ok(first.response.revision > 0);
    const resumed = await student.call("/participant/response");
    assert.deepEqual(resumed.response.mainChoices, first.response.mainChoices);
    const lostAck = await student.call("/participant/response", "PUT", { ...answer(prc, false, 1), revision: 0 });
    assert.equal(lostAck.response.revision, first.response.revision);
    await student.call("/participant/response", "PUT", { ...answer(prc, false, 2), revision: 0 }, 409);
    const revised = await student.call("/participant/response", "PUT", { ...answer(prc, true, 1), revision: first.response.revision });
    assert.equal(revised.response.mainDiagnosticId, prc.diagnostics[2].id);
    assert.deepEqual(revised.response.mainChoices, answer(prc, true, 1).mainChoices);
    const state = await student.call("/participant/state");
    assert.equal(JSON.stringify(state).includes("case_snapshot"), false);
    const privateResults = await student.call("/participant/results");
    assert.equal(privateResults.score, null);
    assert.deepEqual(privateResults.panel, {});
    assert.equal(privateResults.expertPanel, undefined);
    await student.call("/participant/response", "PUT", { ...answer(prc), mainChoices: [{ ...answer(prc).mainChoices[0], points: 3 }], revision: revised.response.revision }, 400);
    await student.call(`/launches/${students.id}/results`, "GET", undefined, [401, 403, 404]);
    await student.call("/participant/submit", "POST", {});
    await student.call("/participant/submit", "POST", {});
    const stored = await pool.query("SELECT count(*)::int AS n FROM prc_private.responses WHERE launch_id=$1 AND state='submitted'", [students.id]);
    assert.equal(stored.rows[0].n, 1);
    assert.deepEqual((await pool.query("SELECT snapshot FROM prc_private.references WHERE launch_id=$1", [panel.id])).rows[0].snapshot, initialReference);
  });

  await t.test("revelation precedes scores; projection and student results contain no peer identities", async () => {
    await owner.session.call(`/launches/${students.id}/close`, "POST", {});
    await owner.session.call(`/launches/${students.id}/reveal`, "POST", { mainDiagnostic: true });
    const revealed = await student.call("/participant/results");
    assert.equal(revealed.published, false);
    assert.equal(revealed.score, null);
    assert.ok(revealed.panel.diagnostics?.length > 0);
    const projection = await owner.session.call(`/launches/${students.id}/projection`);
    assert.equal(JSON.stringify(projection).includes("Student submitted"), false);
    assert.equal(JSON.stringify(projection).includes("Student draft"), false);
    assert.equal(JSON.stringify(projection).includes("score_components"), false);
    await owner.session.call(`/launches/${students.id}/reveal`, "POST", { mainDiagnostic: true, mainArguments: true, alternativeDiagnostic: true, alternativeArguments: true, reference: true });
    await owner.session.call(`/launches/${students.id}/publish`, "POST", {});
    const resumedAfterClose = await new Session().call(`/launches/${students.id}/join`, "POST", { pseudonym: "Student submitted", joinKey: studentJoinKey });
    assert.equal(resumedAfterClose.participantId, studentParticipantId);
    const result = await student.call("/participant/results");
    assert.equal(result.published, true);
    assert.ok(result.score > 0 && result.score <= 20);
    assert.equal(result.components.percentage, result.score * 5);
    assert.ok(result.panel.distributions.length > 0);
    assert.equal(JSON.stringify(result).includes("Student draft"), false);
    const notSubmitted = await draft.call("/participant/results");
    assert.equal(notSubmitted.response.state, "draft");
    assert.equal(notSubmitted.score, null);
    assert.deepEqual(notSubmitted.components, {});
  });

  await t.test("close racing with submit commits at most one definitive response", async () => {
    const launch = await owner.session.call(`/prcs/${prc.id}/launches`, "POST", { role: "students" }, 201);
    const participant = new Session();
    await participant.call(`/launches/${launch.id}/join`, "POST", { pseudonym: "Race student" });
    await save(participant, answer(prc));
    await Promise.all([
      owner.session.call(`/launches/${launch.id}/close`, "POST", {}),
      participant.call("/participant/submit", "POST", {}, [200, 409]),
      participant.call("/participant/submit", "POST", {}, [200, 409]),
    ]);
    const counts = await pool.query("SELECT count(*)::int AS total, count(*) FILTER (WHERE state='submitted')::int AS submitted FROM prc_private.responses WHERE launch_id=$1", [launch.id]);
    assert.equal(counts.rows[0].total, 1);
    assert.ok([0, 1].includes(counts.rows[0].submitted));
    await participant.call("/participant/response", "PUT", { ...answer(prc), revision: 1 }, 409);
  });

  await t.test("clinical categories are optional and existing categories can be cleared", async () => {
    const input = completeCase();
    const { category: categoryToKeep, ...observation } = input.observations[0];
    const observations = [observation, { ...input.observations[1], category: categoryToKeep }];
    const created = await owner.session.call("/prcs", "POST", { ...input, observations }, 201);
    const path = `/prcs/${created.id}`;
    const saved = await owner.session.call(path);
    assert.equal(saved.observations[0].category, "");
    assert.equal(saved.observations[1].category, categoryToKeep);
    observations[1] = { ...observations[1], category: "" };
    await owner.session.call(path, "PUT", { ...input, observations, version: saved.version });
    const updated = await owner.session.call(path);
    assert.equal(updated.observations[1].category, "");
    assert.equal(updated.observations[1].text, input.observations[1].text);
  });

  await t.test("trial campaigns cannot generate references and library edits preserve history", async () => {
    const trial = await owner.session.call(`/prcs/${prc.id}/trial`, "POST", {}, 201);
    const trialLaunch = trial.launch;
    assert.ok(trialLaunch.id);
    await owner.session.call(`/launches/${trialLaunch.id}/join`, "POST", {
      pseudonym: "Teacher trial",
      invitationToken: new URL(trial.invitationUrl).searchParams.get("invite"),
    });
    assert.ok(owner.session.cookie.includes("prc_session="));
    assert.ok(owner.session.cookie.includes("prc_participant_session="));
    assert.equal((await owner.session.call("/auth/me")).user.id, owner.id);
    assert.equal((await owner.session.call("/participant/response")).joinInfo.role, "panel");
    await owner.session.call(`/launches/${trialLaunch.id}/close`, "POST", {});
    await owner.session.call(`/launches/${trialLaunch.id}/reference/generate`, "POST", { minimumPanelSize: 1 }, [400, 409]);
    const duplicate = await owner.session.call(`/prcs/${prc.id}/duplicate`, "POST", {}, 201);
    assert.notEqual(duplicate.id, prc.id);
    await owner.session.call(`/prcs/${prc.id}`, "PATCH", { archived: true });
    assert.equal((await owner.session.call("/prcs")).some((row: any) => row.id === prc.id), false);
    assert.equal((await owner.session.call("/prcs?archived=true")).some((row: any) => row.id === prc.id), true);
    await owner.session.call(`/prcs/${prc.id}`, "PATCH", { archived: false });
    const original = await owner.session.call(`/prcs/${prc.id}`);
    await owner.session.call(`/prcs/${prc.id}`, "PUT", { ...original, diagnostics: original.diagnostics.map((d: any) => d.label), scenario: "Changed clinical version" });
    const oldLaunch = (await pool.query("SELECT case_snapshot FROM prc_private.launches WHERE id=$1", [panel.id])).rows[0];
    assert.equal(oldLaunch.case_snapshot.scenario, prc.scenario);
    assert.deepEqual((await pool.query("SELECT snapshot FROM prc_private.references WHERE launch_id=$1", [panel.id])).rows[0].snapshot, initialReference);
  });

  await t.test("only the owner can permanently delete draft, active, completed and archived PRCs with all dependent data", async () => {
    const colleague = await newUser();
    const unaffected = await colleague.session.call('/prcs', 'POST', completeCase(), 201);
    const blank = await owner.session.call('/prcs', 'POST', { name: 'Brouillon à supprimer', scenario: '', diagnostics: [], observations: [] }, 201);
    await owner.session.call(`/prcs/${blank.id}`, 'DELETE', {}, 400);
    await owner.session.call(`/prcs/${blank.id}`, 'DELETE', { confirm: 'true' }, 400);
    assert.equal((await owner.session.call(`/prcs/${blank.id}`)).id, blank.id);
    await anonymous.call(`/prcs/${blank.id}`, 'DELETE', { confirm: true }, 401);
    await colleague.session.call(`/prcs/${blank.id}`, 'DELETE', { confirm: true }, 404);
    await admin.session.call(`/prcs/${blank.id}`, 'DELETE', { confirm: true }, 404);
    assert.deepEqual(await owner.session.call(`/prcs/${blank.id}`, 'DELETE', { confirm: true }), { id: blank.id, deleted: true });
    await owner.session.call(`/prcs/${blank.id}`, 'DELETE', { confirm: true }, 404);

    for (const state of ['active', 'completed', 'archived']) {
      const item = await owner.session.call('/prcs', 'POST', completeCase(), 201);
      const referencePanel = await createReference(owner.session, item, 1);
      const group = await owner.session.call(`/prcs/${item.id}/launches`, 'POST', { role: 'students' }, 201);
      const participant = new Session();
      const joined = await participant.call(`/launches/${group.id}/join`, 'POST', { pseudonym: 'Étudiant test', code: group.code, joinKey: randomUUID() });
      await save(participant, answer(item));
      await participant.call('/participant/submit', 'POST', {});
      if (state !== 'active') {
        await owner.session.call(`/launches/${group.id}/close`, 'POST', {});
        await owner.session.call(`/launches/${group.id}/publish`, 'POST', {});
      }
      if (state === 'archived') await owner.session.call(`/prcs/${item.id}`, 'PATCH', { archived: true });
      const copy = await owner.session.call(`/prcs/${item.id}/duplicate`, 'POST', {}, 201);
      await owner.session.call(`/prcs/${item.id}/collaborators`, 'POST', { username: colleague.username, manageSessions: true });
      assert.equal((await colleague.session.call(`/prcs/${item.id}`)).permissions.delete, false);
      await colleague.session.call(`/prcs/${item.id}`, 'DELETE', { confirm: true }, 404);
      const participantIds = (await pool.query('SELECT id FROM prc_private.participants WHERE launch_id=ANY($1::uuid[])', [[referencePanel.id, group.id]])).rows.map(row => row.id);
      const referenceId = (await pool.query('SELECT reference_id FROM prc_private.launches WHERE id=$1', [group.id])).rows[0].reference_id;
      await owner.session.call(`/prcs/${item.id}`, 'DELETE', { confirm: true });
      for (const table of ['prcs', 'prc_versions', 'prc_collaborators', 'launches']) {
        const column = table === 'prcs' ? 'id' : 'prc_id';
        assert.equal((await pool.query(`SELECT count(*)::int AS n FROM prc_private.${table} WHERE ${column}=$1`, [item.id])).rows[0].n, 0);
      }
      for (const table of ['participants', 'responses', 'invitations']) {
        assert.equal((await pool.query(`SELECT count(*)::int AS n FROM prc_private.${table} WHERE launch_id=ANY($1::uuid[])`, [[referencePanel.id, group.id]])).rows[0].n, 0);
      }
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM prc_private.sessions WHERE participant_id=ANY($1::uuid[])', [participantIds])).rows[0].n, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM prc_private.references WHERE id=$1', [referenceId])).rows[0].n, 0);
      await owner.session.call(`/prcs/${item.id}`, 'GET', undefined, 404);
      await colleague.session.call(`/prcs/${item.id}`, 'GET', undefined, 404);
      await participant.call('/participant/response', 'GET', undefined, 401);
      await anonymous.call(`/join/${group.code}`, 'GET', undefined, 404);
      await new Session().call(`/launches/${group.id}/join`, 'POST', { pseudonym: 'Trop tard', code: group.code }, 404);
      assert.equal((await owner.session.call(`/prcs/${copy.id}`)).id, copy.id);
      assert.equal((await owner.session.call('/auth/me')).user.id, owner.id);
      assert.equal((await colleague.session.call(`/prcs/${unaffected.id}`)).id, unaffected.id);
      assert.ok(joined.participantId);
    }
  });

  await t.test("concurrent save and deletion cannot recreate a removed PRC", async () => {
    const input = completeCase();
    const item = await owner.session.call('/prcs', 'POST', input, 201);
    await Promise.all([
      owner.session.call(`/prcs/${item.id}`, 'PUT', { ...input, scenario: 'Dernière modification', version: 1 }, [200, 404]),
      owner.session.call(`/prcs/${item.id}`, 'DELETE', { confirm: true }),
    ]);
    await owner.session.call(`/prcs/${item.id}`, 'GET', undefined, 404);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM prc_private.prc_versions WHERE prc_id=$1', [item.id])).rows[0].n, 0);
  });

  await t.test("deactivation and password reset invalidate existing sessions", async () => {
    await admin.session.call(`/teachers/${other.id}`, "PATCH", { active: false });
    await other.session.call("/auth/me", "GET", undefined, 401);
    await other.session.call("/prcs", "GET", undefined, 401);
    await admin.session.call(`/teachers/${other.id}`, "PATCH", { active: true });
    const active = new Session();
    await active.call("/auth/login", "POST", { username: other.username, password: other.password });
    await admin.session.call(`/teachers/${other.id}`, "PATCH", { password: "reset-test-password-only" });
    assert.deepEqual(
      await admin.session.call(`/teachers/${other.id}/temporary-password`, "POST"),
      { password: "reset-test-password-only" },
    );
    await active.call("/auth/me", "GET", undefined, 401);
    await new Session().call("/auth/login", "POST", { username: other.username, password: other.password }, 401);
    const reset = new Session();
    assert.equal((await reset.call("/auth/login", "POST", { username: other.username, password: "reset-test-password-only" })).user.mustChangePassword, true);
  });

  await t.test("Toux demo is complete, idempotent, computed and isolated by teacher", async () => {
    const fixture = await anonymous.call("/demo-case");
    assert.equal(fixture.observations.length, 20);
    assert.doesNotMatch(fixture.scenario, /fictif|démonstration|\n/i);
    for (const clinicalDetail of [
      "toux sèche persistante depuis huit semaines", "hypertension depuis trois mois",
      "trois semaines après l’introduction", "pas de toux chronique auparavant",
      "après les repas et en position couchée", "nocturnes sans réveil par suffocation",
      "brûlures d’estomac", "environ deux fois par semaine",
      "rhinorrhée claire et des éternuements plus marqués au printemps",
      "écoulement dans l’arrière-gorge", "se racle souvent la gorge le jour",
      "rhinite allergique", "jamais reçu de diagnostic d’asthme",
      "ne fume pas", "aucune exposition professionnelle respiratoire",
      "ni fièvre, ni frissons", "ni hémoptysie, ni perte de poids involontaire",
      "aucun sifflement", "essoufflement à l’effort habituel ni nouvelle limitation",
      "ni râles ni sibilances", "36,7 °C et sa saturation de 98 % à l’air ambiant",
      "radiographie pulmonaire récente ne montre aucune anomalie aiguë",
      "bref essai de bronchodilatateur prescrit n’a pas apporté d’amélioration nette",
    ]) assert.ok(fixture.scenario.includes(clinicalDetail), clinicalDetail);
    const finishDemo = async (session: InstanceType<typeof Session>, fresh = false) => {
      let previous = fresh ? 0 : null;
      for (let attempt = 0; attempt < 20; attempt++) {
        const result = await session.call("/demo", "POST", {}, [200, 201]);
        const progress = result.progress.expertsSubmitted + result.progress.studentsSubmitted;
        if (previous !== null) assert.ok(progress - previous <= 4, "A demo request exceeds its bounded batch");
        previous = progress;
        const marker = await pool.query("SELECT lease_token FROM prc_private.demo_installations WHERE prc_id=$1", [result.prcId]);
        assert.ok(marker.rows[0].lease_token === null, "Demo lease retained across HTTP requests");
        if (!result.pending) return result;
      }
      assert.fail("Demo initialization did not finish within twenty bounded requests.");
    };
    const first = await finishDemo(owner.session, true);
    const again = await finishDemo(owner.session);
    assert.equal(first.prcId, again.prcId);
    assert.equal(first.panelLaunchId, again.panelLaunchId);
    assert.equal(first.studentLaunchId, again.studentLaunchId);
    const expertCounts = await pool.query("SELECT count(*)::int AS n FROM prc_private.responses WHERE launch_id=$1 AND state='submitted'", [first.panelLaunchId]);
    assert.equal(expertCounts.rows[0].n, 10);
    const reference = (await pool.query("SELECT snapshot FROM prc_private.references WHERE launch_id=$1", [first.panelLaunchId])).rows[0].snapshot;
    assert.equal(reference.totalSubmissions, 10);
    assert.ok(reference.distributions.some((row: any) => row.expertCount > 0 && row.expertCount < 5));
    const responses = await pool.query("SELECT * FROM prc_private.responses WHERE launch_id=$1", [first.studentLaunchId]);
    assert.equal(responses.rows.length, 5);
    assert.equal(responses.rows.filter((row: any) => row.state === "submitted").length, 4);
    const { scoreSubmission } = await import("./scoring.js");
    for (const row of responses.rows.filter((entry: any) => entry.state === "submitted")) {
      const result = scoreSubmission({ mainDiagnosticId: row.main_diagnostic_id, alternativeDiagnosticId: row.alternative_diagnostic_id, mainChoices: row.main_choices, alternativeChoices: row.alternative_choices, panel: reference.distributions });
      assert.equal(Number(row.score), Number(result.total.toFixed(2)));
    }
    const independentOwner = await newUser();
    const independent = await finishDemo(independentOwner.session, true);
    assert.notEqual(independent.prcId, first.prcId);
    await independentOwner.session.call(`/prcs/${first.prcId}`, "GET", undefined, 404);
    const document = await owner.session.call(`/prcs/${first.prcId}`);
    const expertRows = (await pool.query("SELECT main_choices, alternative_choices FROM prc_private.responses WHERE launch_id=$1 AND state='submitted'", [first.panelLaunchId])).rows;
    assert.equal(expertRows.length, 10);
    for (const response of expertRows) {
      assert.equal(response.main_choices.length, 5);
      assert.equal(response.alternative_choices.length, 5);
      for (const choice of [...response.main_choices, ...response.alternative_choices]) assert.ok([1, 2, 3].includes(choice.points));
    }
    assert.equal(document.launches.some((launch: any) => launch.deliveryMode === 'asynchronous'), false);
    await anonymous.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'asynchronous' }, 401);
    await independentOwner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'asynchronous' }, 404);
    await owner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', {}, 400);
    await owner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'invalid' }, 400);
    const [sync, syncRetry] = await Promise.all([0, 1].map(() => owner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'synchronous' })));
    assert.equal(sync.id, syncRetry.id);
    assert.equal(sync.status, 'open');
    assert.equal(sync.guidedReview, true);
    const syncStudent = new Session();
    // Student-supplied mode flags cannot override the teacher's frozen choice.
    const joined = await syncStudent.call(`/launches/${sync.id}/join`, 'POST', { pseudonym: 'Étudiant Toux synchrone', code: sync.code, deliveryMode: 'asynchronous', studentWorkflow: { deliveryMode: 'asynchronous' } });
    assert.equal(joined.joinInfo.deliveryMode, 'synchronous');
    assert.equal(joined.joinInfo.requiredChoices, 5);
    await syncStudent.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'asynchronous' }, 401);
    await syncStudent.call(`/prcs/${first.prcId}/launches`, 'POST', { role: 'students', deliveryMode: 'asynchronous' }, 401);
    const syncDraft = await syncStudent.call('/participant/response');
    await syncStudent.call('/participant/response', 'PUT', { ...answer(document), revision: syncDraft.response.revision, deliveryMode: 'asynchronous', studentWorkflow: { deliveryMode: 'asynchronous' } });
    await syncStudent.call('/participant/submit', 'POST', { deliveryMode: 'asynchronous' });
    const waiting = await syncStudent.call('/participant/results');
    assert.equal(waiting.deliveryMode, 'synchronous');
    assert.equal(waiting.score, null);
    assert.equal(waiting.studentReview, undefined);
    const async = await owner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'asynchronous' });
    assert.notEqual(async.code, sync.code);
    assert.notEqual(async.id, first.studentLaunchId);
    assert.equal((await owner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'asynchronous' })).id, async.id);
    const asyncStudent = new Session();
    await asyncStudent.call(`/launches/${async.id}/join`, 'POST', { pseudonym: 'Étudiant Toux asynchrone', code: async.code });
    const draftResult = await asyncStudent.call('/participant/results');
    assert.equal(draftResult.score, null);
    assert.equal(draftResult.studentReview, undefined);
    await save(asyncStudent, answer(document));
    await asyncStudent.call('/participant/submit', 'POST', {});
    const corrected = await asyncStudent.call('/participant/results');
    assert.equal(corrected.deliveryMode, 'asynchronous');
    assert.equal(corrected.status, 'open');
    assert.ok(Number.isFinite(corrected.score));
    assert.equal(corrected.studentReview.corrections.length, 2);
    assert.equal(corrected.studentReview.comparisonVisible, false);
    assert.deepEqual(corrected.class, {});
    assert.equal((await pool.query('SELECT reference_id FROM prc_private.launches WHERE id=$1', [async.id])).rows[0].reference_id,
      (await pool.query('SELECT reference_id FROM prc_private.launches WHERE id=$1', [sync.id])).rows[0].reference_id);
    await owner.session.call(`/launches/${sync.id}/close`, 'POST', {});
    await owner.session.call(`/launches/${sync.id}/discussion`, 'POST', { action: 'comparison' });
    const comparison = (await syncStudent.call('/participant/results')).studentReview;
    assert.equal(comparison.comparisonVisible, true);
    assert.equal(comparison.comparison.length, 4);assert.ok(comparison.comparison.every((row:any)=>row.panelCount>0));
    await owner.session.call(`/launches/${sync.id}/discussion`, 'POST', { action: 'diagnostic', diagnosticId: document.diagnostics[0].id });
    assert.equal((await syncStudent.call('/participant/results')).studentReview.corrections.length, 1);
    const replacement = await owner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'synchronous' });
    assert.notEqual(replacement.id, sync.id);
    assert.equal((await owner.session.call(`/launches/${sync.id}`)).status, 'revealed');
    const countsAfter = await owner.session.call('/demo', 'POST', {});
    assert.equal(countsAfter.prcId, first.prcId);
    assert.equal(countsAfter.progress.expertsSubmitted, 10);
    assert.equal(countsAfter.progress.studentsSubmitted, 4);
    const colleague = await newUser();
    await owner.session.call(`/prcs/${first.prcId}/collaborators`, 'POST', { username: colleague.username });
    await colleague.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'asynchronous' }, 404);
    await owner.session.call(`/prcs/${first.prcId}`, 'PATCH', { archived: true });
    await owner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'asynchronous' }, 409);
    await owner.session.call(`/prcs/${first.prcId}`, 'PATCH', { archived: false });
    const regular = await owner.session.call('/prcs', 'POST', completeCase(), 201);
    await owner.session.call(`/prcs/${regular.id}/demo-session`, 'POST', { deliveryMode: 'asynchronous' }, 409);
    await owner.session.call(`/prcs/${first.prcId}`, 'PUT', { ...document, diagnostics: document.diagnostics.map((row: any) => row.label), version: document.version, scenario: 'Cas modifié, nouveau panel nécessaire' });
    await owner.session.call(`/prcs/${first.prcId}/demo-session`, 'POST', { deliveryMode: 'asynchronous' }, 409);
    await owner.session.call(`/prcs/${first.prcId}`, 'DELETE', { confirm: true });
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM prc_private.demo_installations WHERE owner_id=$1', [owner.id])).rows[0].n, 0);
    await owner.session.call(`/prcs/${first.prcId}`, 'GET', undefined, 404);
    const recreated = await finishDemo(owner.session, true);
    assert.notEqual(recreated.prcId, first.prcId);
    assert.equal((await independentOwner.session.call(`/prcs/${independent.prcId}`)).id, independent.prcId);
  });
  await t.test('preflight is private and read-only, preserves chosen order and verifies frozen versions and customized maxima at creation', async () => {
    const host=await newUser(), outsider=await newUser();
    const items=[],panels=[];
    for(let i=0;i<2;i++){
      const item=await host.session.call('/prcs','POST',{...completeCase(),name:`Récapitulatif ${i+1}`},201);items.push(item);
      const panel=await createReference(host.session,item,1);panels.push(panel);
      const ref=(await host.session.call(`/launches/${panel.id}`)).reference, rubric=structuredClone(ref.rubric);
      rubric.diagnostics.forEach((d:any)=>d.mainPoints=3.1+i/10);
      await host.session.call(`/launches/${panel.id}/reference/rubric`,'PUT',{revision:ref.rubric.revision,rubric});
    }
    const counts=async()=>(await pool.query(`SELECT (SELECT count(*)::int FROM prc_private.teaching_sessions) AS sessions,(SELECT count(*)::int FROM prc_private.launches) AS launches,(SELECT count(*)::int FROM prc_private.participants) AS participants,(SELECT count(*)::int FROM prc_private.responses) AS responses`)).rows[0];
    const input={role:'students',deliveryMode:'asynchronous',prcIds:[items[1].id,items[0].id]};
    const before=await counts();
    await anonymous.call('/teaching-sessions/preview','POST',input,401);
    await outsider.session.call('/teaching-sessions/preview','POST',input,404);
    const preview=await host.session.call('/teaching-sessions/preview','POST',input);
    assert.deepEqual(await counts(),before);assert.equal(preview.maximum,30.3);assert.equal(preview.attainableMaximum,30.3);
    assert.equal(preview.deliveryMode,'asynchronous');assert.match(preview.preparationToken,/^[a-f0-9]{64}$/);
    assert.deepEqual(preview.cases.map((c:any)=>c.id),input.prcIds);
    assert.equal(preview.cases[0].grading.maximum,15.2);assert.equal(preview.cases[1].grading.maximum,15.1);
    assert.deepEqual(preview.cases[1].observations,items[0].observations);assert.deepEqual(preview.cases[1].diagnostics,items[0].diagnostics);
    assert.ok(preview.cases.every((c:any)=>c.corrected&&c.version===1));assert.equal(preview.cases[0].rubric,undefined);assert.equal(preview.code,undefined);
    assert.equal((await host.session.call('/teaching-sessions/preview','POST',input)).preparationToken,preview.preparationToken);
    const request={...input,name:'Séance vérifiée',preparationToken:preview.preparationToken};
    await host.session.call('/teaching-sessions','POST',{...request,prcIds:[...input.prcIds].reverse()},409);
    await host.session.call('/teaching-sessions','POST',{...request,deliveryMode:'synchronous'},409);
    await host.session.call('/teaching-sessions','POST',{...request,preparationToken:'invalide'},400);
    assert.deepEqual(await counts(),before);
    const created=await host.session.call('/teaching-sessions','POST',request,201);
    const detail=await host.session.call(`/teaching-sessions/${created.id}`);
    assert.equal(detail.report.maximum,preview.maximum);assert.deepEqual(detail.cases.map((c:any)=>c.maximum),preview.cases.map((c:any)=>c.grading.maximum));
    for(let i=0;i<detail.cases.length;i++) {
      const launch=(await host.session.call(`/launches/${detail.cases[i].id}`));
      assert.equal(launch.caseVersion,preview.cases[i].version);assert.deepEqual(launch.case.observations,preview.cases[i].observations);
    }
    // A changed rubric invalidates the inspected summary without creating any session or copy.
    const reference=(await host.session.call(`/launches/${panels[0].id}`)).reference;
    const rubric=structuredClone(reference.rubric);rubric.clinicalMaximum=4;
    await host.session.call(`/launches/${panels[0].id}/reference/rubric`,'PUT',{revision:reference.rubric.revision,rubric});
    const after=await counts();await host.session.call('/teaching-sessions','POST',request,409);assert.deepEqual(await counts(),after);
    const refreshed=await host.session.call('/teaching-sessions/preview','POST',input);
    assert.notEqual(refreshed.preparationToken,preview.preparationToken);assert.equal(refreshed.maximum,28.3);
    const revised=await host.session.call('/teaching-sessions','POST',{...request,preparationToken:refreshed.preparationToken},201);
    assert.equal((await host.session.call(`/teaching-sessions/${revised.id}`)).report.maximum,28.3);
    assert.equal((await host.session.call(`/teaching-sessions/${created.id}`)).report.maximum,30.3);
    // Case edits and new reference versions also invalidate an older summary.
    const current=await host.session.call(`/prcs/${items[0].id}`);
    await host.session.call(`/prcs/${items[0].id}`,'PUT',{...current,version:current.version,scenario:'Scénario modifié après vérification.',diagnostics:current.diagnostics.map((d:any)=>d.label)});
    await host.session.call('/teaching-sessions','POST',{...request,preparationToken:refreshed.preparationToken},409);
    for(const prcIds of [[],[items[1].id,items[1].id],['bad-id']]) await host.session.call('/teaching-sessions/preview','POST',{...input,prcIds},400);
  });
  await t.test('expert preflight requires complete authorized cases but no student correction or artificial grade', async()=>{
    const host=await newUser(), item=await host.session.call('/prcs','POST',completeCase(),201);
    const input={role:'panel',deliveryMode:'synchronous',prcIds:[item.id]};
    const preview=await host.session.call('/teaching-sessions/preview','POST',input);
    assert.equal(preview.maximum,null);assert.equal(preview.attainableMaximum,null);assert.equal(preview.cases[0].grading,null);
    assert.deepEqual(preview.cases[0].observations,item.observations);
    await host.session.call('/teaching-sessions/preview','POST',{...input,role:'students'},409);
    await host.session.call('/teaching-sessions/preview','POST',{...input,deliveryMode:'asynchronous'},400);
    await host.session.call('/teaching-sessions','POST',{...input,name:'Panel vérifié',preparationToken:preview.preparationToken},201);
  });

  await t.test('teacher-authorized asynchronous session advances each learner independently and releases only personal correction before closure', async () => {
    const host=await newUser(), outsider=await newUser();
    const items=[];
    for(const name of ['Asynchrone A','Asynchrone B']) {
      const item=await host.session.call('/prcs','POST',{...completeCase(),name},201);
      await createReference(host.session,item,1); items.push(item);
    }
    const created=await host.session.call('/teaching-sessions','POST',{name:'Même préparation, parcours autonome',role:'students',prcIds:items.map(i=>i.id)},201);
    const endpoint=`/teaching-sessions/${created.id}`;
    const before=await host.session.call(endpoint);
    assert.equal(before.deliveryMode,'synchronous');
    const snapshots=(await pool.query('SELECT case_snapshot FROM prc_private.launches WHERE id=ANY($1::uuid[]) ORDER BY id',[before.cases.map((c:any)=>c.id)])).rows;
    await anonymous.call(`${endpoint}/mode`,'POST',{deliveryMode:'asynchronous'},401);
    await outsider.session.call(`${endpoint}/mode`,'POST',{deliveryMode:'asynchronous'},404);
    await host.session.call(`${endpoint}/mode`,'POST',{deliveryMode:'invalid'},400);
    await host.session.call(`${endpoint}/mode`,'POST',{deliveryMode:['asynchronous']},400);
    await host.session.call(`${endpoint}/mode`,'POST',{deliveryMode:'asynchronous'});
    await host.session.call(`${endpoint}/mode`,'POST',{deliveryMode:'synchronous'});
    const restored=(await pool.query('SELECT case_snapshot FROM prc_private.launches WHERE id=ANY($1::uuid[]) ORDER BY id',[before.cases.map((c:any)=>c.id)])).rows;
    assert.deepEqual(restored,snapshots);
    await host.session.call(`${endpoint}/mode`,'POST',{deliveryMode:'asynchronous'});
    assert.equal((await anonymous.call(`/join/${created.code}`)).deliveryMode,'asynchronous');
    const first=new Session(),second=new Session(),key=randomUUID();
    for(const [learner,joinKey] of [[first,key],[second,randomUUID()]] as const) await learner.call(`${endpoint}/join`,'POST',{pseudonym:learner===first?'Premier':'Autre étudiant secret',code:created.code,joinKey});
    const expiry=(await pool.query("SELECT extract(epoch FROM expires_at-now()) AS remaining FROM prc_private.sessions WHERE teaching_member_id=(SELECT id FROM prc_private.teaching_members WHERE session_id=$1 AND join_key_hash=$2)",[created.id,(await import('./security.js')).hashToken(key)])).rows[0];
    assert.ok(Number(expiry.remaining)>29*86400);
    const cases=before.cases;
    const review='/participant/teaching-session/cases';
    await anonymous.call(`${review}/0/results`,'GET',undefined,401);
    await first.call(`${review}/0/results`,'GET',undefined,409);
    await first.call(`${review}/1/results`,'GET',undefined,409);
    await first.call(`${review}/99/results`,'GET',undefined,404);

    const next={launchId:cases[0].id,expectedPosition:0};
    await first.call(`${endpoint}/mode`,'POST',{deliveryMode:'synchronous'},401);
    await host.session.call(`${endpoint}/mode`,'POST',{deliveryMode:'synchronous'},409);
    await host.session.call(`${endpoint}/next`,'POST',{expectedPosition:0},409);
    await host.session.call(`/launches/${cases[0].id}/close`,'POST',{},409);
    await first.call('/participant/teaching-session/next','POST',next,409);
    const initial=await first.call('/participant/response');
    assert.equal(initial.joinInfo.scenario,items[0].scenario);
    assert.equal(initial.joinInfo.liveSession,undefined);
    assert.equal((await first.call('/participant/results')).studentReview,undefined);
    assert.equal((await first.call('/participant/results')).score,null);
    await first.call('/participant/response','PUT',{...answer(items[0]),revision:0,launchId:cases[1].id},409);
    await first.call('/participant/response','PUT',{...answer(items[0]),revision:0,launchId:cases[0].id});
    await first.call('/participant/submit','POST',{launchId:cases[0].id});
    const corrected=await first.call('/participant/results');
    assert.equal(corrected.score,15); assert.equal(corrected.published,true);
    assert.ok(corrected.studentReview.corrections.length);
    assert.equal(corrected.gradeDistribution,undefined);
    assert.equal(JSON.stringify(corrected).includes('Autre étudiant secret'),false);
    assert.equal((await second.call('/participant/teaching-session')).session.currentSubmitted,false);
    // Concurrent double clicks cannot skip an unanswered case, and do not move peers.
    const concurrent=await Promise.all([1,2].map(()=>first.call('/participant/teaching-session/next','POST',next,[200,409])));
    assert.equal(concurrent.filter(r=>r.advanced).length,1);
    assert.equal((await first.call('/participant/teaching-session')).session.position,1);
    assert.equal((await second.call('/participant/teaching-session')).session.position,0);
    const past=await first.call(`${review}/0/results`);
    assert.equal(past.case.launchId,cases[0].id);assert.equal(past.score,15);
    assert.deepEqual(past.response,corrected.response);
    assert.deepEqual(past.studentReview,corrected.studentReview);
    assert.equal(past.gradeDistribution,undefined);
    assert.equal((await first.call('/participant/teaching-session')).session.position,1);
    assert.equal((await first.call('/participant/response')).response.state,'draft');
    await first.call(`${review}/1/results`,'GET',undefined,409);
    await second.call(`${review}/0/results`,'GET',undefined,409);
    await first.call(`${review}/0/results`,'PUT',{score:100},404);

    assert.equal((await host.session.call(endpoint)).currentPosition,0);
    await first.call('/participant/response','PUT',{...answer(items[0]),revision:0,launchId:cases[0].id},409);
    await first.call('/participant/submit','POST',{launchId:cases[0].id},409);
    const resume=new Session(); await resume.call(`${endpoint}/join`,'POST',{pseudonym:'Reprise',code:created.code,joinKey:key});
    assert.equal((await resume.call('/participant/teaching-session')).session.position,1);
    await resume.call('/participant/response','PUT',{...answer(items[1]),revision:0,launchId:cases[1].id});
    await resume.call('/participant/submit','POST',{launchId:cases[1].id});
    assert.equal((await resume.call('/participant/results')).score,15);
    await resume.call('/participant/teaching-session/next','POST',{launchId:cases[1].id,expectedPosition:1});
    const own=await resume.call('/participant/teaching-session');
    assert.equal(own.session.status,'finished');assert.equal(own.session.groupFinished,false);
    assert.equal(own.report.own.score,30); assert.equal(own.report.own.complete,true);
    assert.equal(own.report.members,undefined);assert.equal(own.report.distribution,undefined);
    assert.equal(own.report.own.cases[0].reviewAvailable,true);
    assert.equal((await resume.call(`${review}/0/results`)).score,15);
    assert.equal((await resume.call('/participant/teaching-session')).session.status,'finished');

    assert.equal(JSON.stringify(own).includes('Autre étudiant secret'),false);
    await resume.call('/participant/teaching-session/next','POST',{launchId:cases[1].id,expectedPosition:1},409);
    // Applying the complete SQL installer again preserves progress and corrected copies.
    const upgrade=await readFile(new URL('../../../docs/UPGRADE_TEACHING_SESSIONS.sql',import.meta.url),'utf8');
    await pool.query(upgrade);await pool.query(upgrade);
    assert.equal((await resume.call('/participant/teaching-session')).report.own.score,30);
    assert.equal((await second.call('/participant/teaching-session')).session.position,0);
    await outsider.session.call(`${endpoint}/finish`,'POST',{},404);
    await second.call(`${endpoint}/finish`,'POST',{},401);
    await host.session.call(`${endpoint}/finish`,'POST');
    const final=await resume.call('/participant/teaching-session');
    assert.equal(final.session.groupFinished,true);
    assert.equal(final.report.distribution.gradedCount,1);assert.equal(final.report.distribution.excludedCount,1);
    assert.equal(final.report.own.score,30);
    const partial=await second.call('/participant/teaching-session');
    assert.equal(partial.report.own.score,null);assert.equal(partial.report.own.complete,false);
    const nonSubmitted=await second.call(`${review}/0/results`);
    assert.equal(nonSubmitted.response.state,'draft');assert.equal(nonSubmitted.score,null);
    assert.equal(nonSubmitted.response.mainDiagnosticId,null);
    assert.equal(JSON.stringify(nonSubmitted).includes('Premier'),false);

    await second.call('/participant/response','PUT',{...answer(items[0]),revision:0,launchId:cases[0].id},409);
    await second.call('/participant/submit','POST',{launchId:cases[0].id},409);
    const projection=await host.session.call(`${endpoint}/projection`);
    assert.equal(projection.report.members,undefined);assert.equal(projection.report.distribution.gradedCount,1);
    await new Session().call(`${endpoint}/join`,'POST',{pseudonym:'Tardif',code:created.code,joinKey:randomUUID()},409);
    await host.session.call('/teaching-sessions','POST',{name:'Autonome direct',role:'students',deliveryMode:'asynchronous',prcIds:[items[0].id]},201);
    await host.session.call('/teaching-sessions','POST',{name:'Panel invalide',role:'panel',deliveryMode:'asynchronous',prcIds:[items[0].id]},400);
    // A student cannot activate personal advancement within a synchronous lesson.
    const sync=await host.session.call('/teaching-sessions','POST',{name:'Synchrone intact',role:'students',prcIds:[items[0].id]},201);
    const synchronous=new Session();await synchronous.call(`/teaching-sessions/${sync.id}/join`,'POST',{pseudonym:'Synchrone',code:sync.code,joinKey:randomUUID()});
    const context=(await synchronous.call('/participant/teaching-session')).session;
    await synchronous.call('/participant/teaching-session/next','POST',{launchId:context.currentLaunchId,expectedPosition:0},409);
    await synchronous.call('/participant/response','PUT',{...answer(items[0]),revision:0,launchId:context.currentLaunchId},409);
    // Reuse also works after a synchronous session has started, without altering it.
    await host.session.call(`/launches/${context.currentLaunchId}/session`,'POST',{action:'present'});
    const originalSnapshot=(await pool.query('SELECT case_snapshot FROM prc_private.launches WHERE id=$1',[context.currentLaunchId])).rows[0].case_snapshot;
    const countBefore=(await pool.query('SELECT count(*)::int AS n FROM prc_private.prcs')).rows[0].n;
    const reuse=await host.session.call(`/teaching-sessions/${sync.id}/asynchronous`,'POST',{},201);
    const reused=await host.session.call(`/teaching-sessions/${reuse.id}`);
    assert.notEqual(reuse.code,sync.code);assert.equal(reused.deliveryMode,'asynchronous');assert.equal(reused.report.memberCount,0);
    const reusedSnapshot=(await pool.query('SELECT case_snapshot FROM prc_private.launches WHERE id=$1',[reused.cases[0].id])).rows[0].case_snapshot;
    assert.deepEqual(reusedSnapshot.studentWorkflow.rubric,originalSnapshot.studentWorkflow.rubric);
    assert.deepEqual(reusedSnapshot.observations,originalSnapshot.observations);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM prc_private.prcs')).rows[0].n,countBefore);
    assert.equal((await synchronous.call('/participant/teaching-session')).session.deliveryMode,'synchronous');
    assert.equal((await synchronous.call('/participant/state')).liveSession.phase,'case');
    await outsider.session.call(`/teaching-sessions/${sync.id}/asynchronous`,'POST',{},404);

  });

  await t.test('one session identity follows ordered cases, freezes grading and publishes a private cumulative report', async () => {
    const host=await newUser(), outsider=await newUser();
    const a=await host.session.call('/prcs','POST',{...completeCase(),name:'Séance — cas A'},201);
    const b=await host.session.call('/prcs','POST',{...completeCase(),name:'Séance — cas B'},201);
    const panels=[await createReference(host.session,a,1),await createReference(host.session,b,1)];
    for(let i=0;i<2;i++){
      const reference=(await host.session.call(`/launches/${panels[i].id}`)).reference;
      const rubric=structuredClone(reference.rubric);
      rubric.diagnostics.forEach((d:any)=>{d.mainPoints=3.1+i/10;});
      await host.session.call(`/launches/${panels[i].id}/reference/rubric`,'PUT',{revision:reference.rubric.revision,rubric});
    }
    const unused=await host.session.call('/prcs','POST',{...completeCase(),name:'Cas sans corrigé'},201);
    const before=await pool.query('SELECT (SELECT count(*)::int FROM prc_private.teaching_sessions) AS sessions,(SELECT count(*)::int FROM prc_private.launches) AS launches');
    await host.session.call('/teaching-sessions','POST',{name:'Invalide',role:'students',prcIds:[a.id,unused.id]},409);
    assert.deepEqual((await pool.query('SELECT (SELECT count(*)::int FROM prc_private.teaching_sessions) AS sessions,(SELECT count(*)::int FROM prc_private.launches) AS launches')).rows,before.rows);
    await anonymous.call('/teaching-sessions','GET',undefined,401);
    await host.session.call('/teaching-sessions','POST',{name:'Doublon',role:'students',prcIds:[a.id,a.id]},400);
    const created=await host.session.call('/teaching-sessions','POST',{name:'Séance complète',role:'students',prcIds:[a.id,b.id]},201);
    let detail=await host.session.call(`/teaching-sessions/${created.id}`);
    const [first,second]=detail.cases;
    assert.equal(first.name,a.name); assert.equal(second.name,b.name);
    await outsider.session.call(`/teaching-sessions/${created.id}`,'GET',undefined,404);
    assert.equal((await anonymous.call(`/join/${created.code}`)).name,'Séance complète');
    const future=await host.session.call(`/launches/${second.id}`);
    await anonymous.call(`/join/${future.code}`,'GET',undefined,409);
    await new Session().call(`/launches/${second.id}/join`,'POST',{pseudonym:'Contournement',code:future.code},409);
    await host.session.call(`/launches/${second.id}/session`,'POST',{action:'present'},409);
    const learner=new Session(), partial=new Session();
    const key=randomUUID();
    await learner.call(`/teaching-sessions/${created.id}/join`,'POST',{pseudonym:'Même pseudonyme',code:created.code,joinKey:key});
    await learner.call(`/teaching-sessions/${created.id}/join`,'POST',{pseudonym:'Changement ignoré',code:created.code,joinKey:key});
    await partial.call(`/teaching-sessions/${created.id}/join`,'POST',{pseudonym:'Même pseudonyme',code:created.code,joinKey:randomUUID()});
    const members=(await host.session.call(`/teaching-sessions/${created.id}`)).report.members;
    assert.equal(members.length,2); assert.notEqual(members[0].id,members[1].id);
    assert.equal((await learner.call('/participant/response')).joinInfo.scenario,'');
    await learner.call(`/teaching-sessions/${created.id}`,'GET',undefined,401);
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:0},409);
    const submitCase=async (who:any,item:any,launchId:string)=>{
      const saved=await who.call('/participant/response');
      await who.call('/participant/response','PUT',{...answer(item),revision:saved.response.revision,launchId});
      await who.call('/participant/submit','POST',{launchId});
    };
    await host.session.call(`/launches/${first.id}/session`,'POST',{action:'present'});
    await host.session.call(`/launches/${first.id}/session`,'POST',{action:'open'});
    await learner.call('/participant/response','PUT',{...answer(a),revision:0},409);
    await submitCase(learner,a,first.id);
    assert.equal((await learner.call('/participant/results')).score,null);
    await learner.call('/participant/teaching-session/cases/0/results','GET',undefined,409);

    await host.session.call(`/launches/${first.id}/close`,'POST',{});
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:0},409);
    await host.session.call(`/launches/${first.id}/discussion`,'POST',{action:'comparison'});
    await host.session.call(`/launches/${first.id}/publish`,'POST',{});
    const advances=await Promise.all([0,1].map(()=>host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:0},[200,409])));
    assert.equal(advances.filter(result=>result.advanced).length,1);
    assert.equal((await learner.call('/participant/response')).joinInfo.launchId,second.id);
    assert.equal((await learner.call('/participant/teaching-session')).session.position,1);
    await host.session.call(`/launches/${first.id}/session`,'POST',{action:'open'},409);
    await host.session.call(`/launches/${second.id}/session`,'POST',{action:'present'});
    await host.session.call(`/launches/${second.id}/session`,'POST',{action:'open'});
    await learner.call('/participant/response','PUT',{...answer(a),revision:0,launchId:first.id},409);
    await learner.call('/participant/submit','POST',{launchId:first.id},409);
    const historicReceipt = await learner.call('/participant/submit','POST',{launchId:first.id,expectedRevision:1});
    assert.equal(historicReceipt.launchId,first.id);
    assert.equal(historicReceipt.revision,2);
    await partial.call('/participant/submit','POST',{launchId:first.id,expectedRevision:1},409);
    await learner.call('/participant/submit','POST',{launchId:first.id,expectedRevision:0},409);
    const pulse = await learner.call('/participant/pulse');
    assert.deepEqual(Object.keys(pulse).sort(),['launchId','signature','status']);
    assert.equal(pulse.launchId,second.id);
    await anonymous.call('/participant/pulse','GET',undefined,401);
    await submitCase(learner,b,second.id); await submitCase(partial,b,second.id);
    await host.session.call(`/launches/${second.id}/close`,'POST',{});
    await host.session.call(`/launches/${second.id}/publish`,'POST',{});
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:1});
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:1},409);
    const [full,incomplete,projection]=await Promise.all([
      learner.call('/participant/teaching-session'),
      partial.call('/participant/teaching-session'),
      host.session.call(`/teaching-sessions/${created.id}/projection`),
    ]);
    assert.equal(full.session.status,'finished'); assert.equal(full.report.own.score,30.3); assert.equal(full.report.maximum,30.3);
    assert.equal(full.report.distribution.gradedCount,1);assert.equal(full.report.distribution.excludedCount,1);
    assert.equal(full.report.members,undefined); assert.equal(JSON.stringify(full).includes(members[1].id),false);
    const historical=await learner.call('/participant/teaching-session/cases/0/results');
    assert.equal(historical.case.launchId,first.id);assert.equal(historical.score,15.1);
    assert.equal((await learner.call('/participant/teaching-session')).session.position,1);

    assert.equal(incomplete.report.own.score,null);assert.equal(incomplete.report.own.subtotal,15.2);assert.equal(incomplete.report.own.gradedMaximum,15.2);
    assert.equal(incomplete.report.own.cases[0].score,null);
    assert.equal(projection.report.members,undefined); assert.equal(projection.report.own,null);
    assert.equal(JSON.stringify(projection).includes('Même pseudonyme'),false);
    await new Session().call(`/teaching-sessions/${created.id}/join`,'POST',{pseudonym:'Trop tard',code:created.code,joinKey:randomUUID()},409);
    const resumed=new Session();await resumed.call(`/teaching-sessions/${created.id}/join`,'POST',{pseudonym:'Reprise',code:created.code,joinKey:key});
    assert.equal((await resumed.call('/participant/teaching-session')).report.own.score,30.3);
    await host.session.call(`/prcs/${a.id}`,'DELETE',{confirm:true},409);
    const upgrade=await readFile(new URL('../../../docs/UPGRADE_TEACHING_SESSIONS.sql',import.meta.url),'utf8');
    await pool.query(upgrade);await pool.query(upgrade);
    assert.equal((await resumed.call('/participant/teaching-session')).report.own.score,30.3);
    // A case collaborator cannot see identities from a session they do not own.
    await host.session.call(`/prcs/${a.id}/collaborators`,'POST',{username:outsider.username,manageSessions:true});
    await outsider.session.call(`/launches/${first.id}`,'GET',undefined,404);
    await host.session.call(`/teaching-sessions/${created.id}/archive`,'POST',{});
    assert.ok((await host.session.call(`/teaching-sessions/${created.id}`)).archivedAt);
    assert.equal((await host.session.call('/teaching-sessions')).some((s:any)=>s.id===created.id),false);
    assert.equal((await host.session.call('/teaching-sessions?archived=true')).some((s:any)=>s.id===created.id),true);
    await host.session.call(`/teaching-sessions/${created.id}/archive`,'POST',{archived:false});
    assert.equal((await host.session.call('/teaching-sessions')).some((s:any)=>s.id===created.id),true);
    assert.equal((await host.session.call(`/teaching-sessions/${created.id}`)).status,'finished');
    assert.equal((await learner.call('/participant/teaching-session')).report.own.score,30.3);
  });

  await t.test('expert sessions use the same entry across cases and revocation protects every case in a shared session', async()=>{
    const host=await newUser(), delegate=await newUser();
    const items=[];for(let i=0;i<2;i++)items.push(await host.session.call('/prcs','POST',{...completeCase(),name:`Panel cas ${i}`},201));
    for(const item of items)await host.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:delegate.username,manageSessions:true});
    const created=await delegate.session.call('/teaching-sessions','POST',{name:'Panel en séance',role:'panel',prcIds:items.map(i=>i.id)},201);
    const detail=await delegate.session.call(`/teaching-sessions/${created.id}`);
    await delegate.session.call(`/launches/${detail.cases[0].id}/invitations`,'POST',{name:'Invitation séparée'},409);
    assert.equal((await delegate.session.call(`/launches/${detail.cases[0].id}`)).teachingSession.code,created.code);
    const expert=new Session();await expert.call(`/teaching-sessions/${created.id}/join`,'POST',{pseudonym:'Expert séance',code:created.code,joinKey:randomUUID()});
    for(let i=0;i<items.length;i++){
      const launch=detail.cases[i];
      await delegate.session.call(`/launches/${launch.id}/session`,'POST',{action:'present'});
      await delegate.session.call(`/launches/${launch.id}/session`,'POST',{action:'open'});
      const data=answer(items[i]);data.mainChoices=data.mainChoices.map((c:any)=>({...c,points:3}));data.alternativeChoices=data.alternativeChoices.map((c:any)=>({...c,points:2}));
      await expert.call('/participant/response','PUT',{...data,revision:0,launchId:launch.id});
      await expert.call('/participant/submit','POST',{launchId:launch.id});
      assert.equal((await expert.call('/participant/results')).expertPanel,undefined);
      await delegate.session.call(`/launches/${launch.id}/close`,'POST',{});
      await delegate.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:i});
    }
    assert.equal((await expert.call('/participant/teaching-session')).report.own.submittedCount,2);
    for(const c of detail.cases){
      await delegate.session.call(`/launches/${c.id}/reference/generate`,'POST',{minimumPanelSize:1});
      await delegate.session.call(`/launches/${c.id}/reference/validate`,'POST',{});
    }
    await host.session.call(`/prcs/${items[1].id}/collaborators`,'POST',{username:delegate.username,manageSessions:false});
    await delegate.session.call(`/teaching-sessions/${created.id}`,'GET',undefined,404);
    await delegate.session.call(`/launches/${detail.cases[0].id}`,'GET',undefined,404);
    assert.equal((await delegate.session.call('/teaching-sessions')).length,0);
  });

  await t.test('a closed case without submissions can be explicitly excluded without zeros or a dead end',async()=>{
    const host=await newUser(),items=[];
    for(let i=0;i<2;i++){const item=await host.session.call('/prcs','POST',{...completeCase(),name:`Cas non évalué ${i}`},201);await createReference(host.session,item,1);items.push(item);}
    const created=await host.session.call('/teaching-sessions','POST',{name:'Séance avec cas non évalué',role:'students',prcIds:items.map(i=>i.id)},201);
    const detail=await host.session.call(`/teaching-sessions/${created.id}`),learner=new Session();
    await learner.call(`/teaching-sessions/${created.id}/join`,'POST',{pseudonym:'Participation au second cas',code:created.code,joinKey:randomUUID()});
    await host.session.call(`/launches/${detail.cases[0].id}/close`,'POST',{});
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:0},409);
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:0,skipUnanswered:'yes'},400);
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:0,skipUnanswered:true});
    const second=detail.cases[1].id;
    await host.session.call(`/launches/${second}/session`,'POST',{action:'present'});
    await host.session.call(`/launches/${second}/session`,'POST',{action:'open'});
    await learner.call('/participant/response','PUT',{...answer(items[1]),revision:0,launchId:second});
    await learner.call('/participant/submit','POST',{launchId:second});
    await host.session.call(`/launches/${second}/close`,'POST',{});
    await host.session.call(`/launches/${second}/publish`,'POST',{});
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:1,skipUnanswered:true},409);
    await host.session.call(`/teaching-sessions/${created.id}/next`,'POST',{expectedPosition:1});
    const final=await learner.call('/participant/teaching-session');
    assert.equal(final.report.maximum,15);assert.equal(final.report.gradedCaseCount,1);assert.equal(final.report.own.score,15);assert.equal(final.report.own.complete,true);
    assert.equal(final.report.own.cases[0].score,null);assert.equal(final.report.own.cases[0].skipped,true);assert.equal(final.report.distribution.gradedCount,1);
    assert.equal(final.report.own.cases[0].reviewAvailable,false);
    await learner.call('/participant/teaching-session/cases/0/results','GET',undefined,409);
    assert.equal((await learner.call(`/join/${created.code}`)).canResume,true);
    assert.equal((await anonymous.call(`/join/${created.code}`)).canResume,false);
    const empty=await host.session.call('/teaching-sessions','POST',{name:'Séance sans évaluation',role:'students',prcIds:[items[0].id]},201);
    const emptyCase=(await host.session.call(`/teaching-sessions/${empty.id}`)).cases[0];
    await host.session.call(`/launches/${emptyCase.id}/close`,'POST',{});
    await host.session.call(`/teaching-sessions/${empty.id}/next`,'POST',{expectedPosition:0,skipUnanswered:true});
    const summary=(await host.session.call(`/teaching-sessions/${empty.id}`)).report;
    assert.equal(summary.maximum,0);assert.equal(summary.gradedCaseCount,0);assert.equal(summary.distribution,undefined);
  });

  await t.test("check-in normalizes codes and discloses only the cookie owner's resume identity", async () => {
    const host = await newUser();
    const item = await host.session.call('/prcs', 'POST', completeCase(), 201);
    const live = await host.session.call(`/prcs/${item.id}/launches`, 'POST', {role:'panel',sessionMode:'synchronous'}, 201);
    const formatted = ` ${live.code.slice(0,4).toLowerCase()} - ${live.code.slice(4).toLowerCase()} `;
    const entry = await anonymous.call(`/join/${encodeURIComponent(formatted)}`);
    assert.equal(entry.launchId, live.id); assert.equal(entry.teacherName, host.username); assert.equal(entry.caseCount, 1);
    assert.equal(entry.canResume, false); assert.equal(entry.pseudonym, undefined);
    assert.equal(entry.scenario, ''); assert.deepEqual(entry.observations, []);
    assert.deepEqual(await anonymous.call('/participant/resume'), {available:false});
    const person = new Session(), joinKey=randomUUID();
    await person.call(`/launches/${live.id}/join`, 'POST', {pseudonym:'Expert reconnu',code:formatted,joinKey});
    const own = await person.call(`/join/${live.code}`);
    assert.equal(own.canResume,true); assert.equal(own.pseudonym,'Expert reconnu');
    assert.equal((await person.call('/participant/state')).joinInfo.pseudonym,'Expert reconnu');
    const resume=await person.call('/participant/resume');
    assert.equal(resume.available,true);assert.equal(resume.name,item.name);assert.equal(resume.pseudonym,'Expert reconnu');
    const stranger=await anonymous.call(`/join/${live.code}`);
    assert.equal(stranger.canResume,false);assert.equal(stranger.pseudonym,undefined);
    await person.call(`/launches/${live.id}/join`, 'POST', {pseudonym:'Expert reconnu',code:formatted,joinKey});
    assert.equal((await host.session.call(`/launches/${live.id}`)).participantCount,1);
    const second=await host.session.call('/prcs','POST',completeCase(),201);
    const lesson=await host.session.call('/teaching-sessions','POST',{name:'Séance de confirmation',role:'panel',prcIds:[item.id,second.id]},201);
    const formattedLesson=lesson.code.toLowerCase().replaceAll('-','').replace(/(.{4})/g,'$1 ');
    const lessonEntry=await anonymous.call(`/join/${encodeURIComponent(formattedLesson)}`);
    assert.equal(lessonEntry.teachingSessionId,lesson.id);assert.equal(lessonEntry.caseCount,2);assert.equal(lessonEntry.teacherName,host.username);
    await person.call(`/teaching-sessions/${lesson.id}/join`,'POST',{pseudonym:'Membre de séance',joinKey:randomUUID(),code:formattedLesson});
    assert.equal((await person.call('/participant/resume')).name,'Séance de confirmation');
    assert.equal((await person.call(`/join/${lesson.code}`)).pseudonym,'Membre de séance');
    assert.equal((await person.call(`/join/${live.code}`)).canResume,false);
    await anonymous.call('/join/ZZZZZZZZ','GET',undefined,404);
  });

  await t.test("participant access trials keep frozen cases and rubrics while remaining outside real teaching sessions", async () => {
    const host=await newUser(), stranger=await newUser();
    const item=await host.session.call('/prcs','POST',completeCase(),201);
    const realPanel=await createReference(host.session,item);
    const lessons=[];
    for(const deliveryMode of ['synchronous','asynchronous']) {
      const lesson=await host.session.call('/teaching-sessions','POST',{name:`Essai ${deliveryMode}`,role:'students',deliveryMode,prcIds:[item.id]},201);
      lessons.push({lesson,deliveryMode,source:(await host.session.call(`/teaching-sessions/${lesson.id}`)).cases[0].id});
    }
    await host.session.call(`/prcs/${item.id}`,'PUT',{...item,diagnostics:item.diagnostics.map((d:any)=>d.label),name:'Nouvelle version',version:item.version,observations:item.observations.map((o:any)=>({...o,text:`Modifié : ${o.text}`}))});
    for(const {lesson,deliveryMode,source} of lessons) {
      await anonymous.call(`/launches/${source}/trial`,'POST',{},401);
      await stranger.session.call(`/launches/${source}/trial`,'POST',{},404);
      const frozen=(await pool.query('SELECT * FROM prc_private.launches WHERE id=$1',[source])).rows[0];
      const trial=await host.session.call(`/launches/${source}/trial`,'POST',{},201);
      const copy=(await pool.query('SELECT * FROM prc_private.launches WHERE id=$1',[trial.launchId])).rows[0];
      assert.equal(copy.is_trial,true);assert.equal(copy.role,'students');assert.equal(copy.case_version,frozen.case_version);
      assert.equal(copy.reference_id,frozen.reference_id);assert.equal(copy.case_snapshot.teachingSession,undefined);
      assert.deepEqual(copy.case_snapshot.studentWorkflow,frozen.case_snapshot.studentWorkflow);
      assert.deepEqual(copy.case_snapshot.observations,frozen.case_snapshot.observations);
      assert.equal(copy.case_snapshot.name,item.name);
      assert.equal(new URL(trial.url).pathname,`/join/${trial.code}`);
      const learner=new Session();
      await learner.call(`/launches/${trial.launchId}/join`,'POST',{pseudonym:'Essai étudiant',code:trial.code,joinKey:randomUUID()});
      assert.equal((await learner.call('/participant/response')).joinInfo.isTrial,true);
      assert.equal((await learner.call('/participant/teaching-session')).session,null);
      if(deliveryMode==='synchronous') assert.equal((await learner.call('/participant/state')).liveSession.phase,'answering');
      await save(learner,answer(item));await learner.call('/participant/submit','POST',{});
      if(deliveryMode==='asynchronous') {const result=await learner.call('/participant/results');assert.equal(result.score,13);assert.equal(result.case.grading.maximum,15);}
      const real=await host.session.call(`/launches/${source}`);
      assert.equal(real.participantCount,0);assert.equal(real.submissionCount,0);
      if(deliveryMode==='synchronous') assert.equal(real.liveSession.phase,'lobby');
      assert.equal((await host.session.call(`/teaching-sessions/${lesson.id}`)).report.memberCount,0);
      await host.session.call(`/launches/${trial.launchId}/trial`,'POST',{},409);
    }
    const panelTrial=await host.session.call(`/launches/${realPanel.id}/trial`,'POST',{},201);
    assert.equal((await host.session.call(`/launches/${panelTrial.launchId}`)).role,'panel');
    await host.session.call(`/launches/${panelTrial.launchId}/close`,'POST',{});
    await host.session.call(`/launches/${panelTrial.launchId}/reference/generate`,'POST',{minimumPanelSize:1},409);
  });

  await t.test("automatic attendance lists only synchronous students with immutable first registration time", async()=>{
    const host=await newUser(), outsider=await newUser();
    const item=await host.session.call('/prcs','POST',completeCase(),201);await createReference(host.session,item);
    const live=await host.session.call(`/prcs/${item.id}/launches`,'POST',{role:'students',deliveryMode:'synchronous',sessionMode:'synchronous'},201);
    const path=`/attendance/launches/${live.id}`;
    await anonymous.call(path,'GET',undefined,401);await outsider.session.call(path,'GET',undefined,404);
    assert.equal((await host.session.call(path)).count,0);
    const learner=new Session(), peer=new Session(), key=randomUUID();
    const first=await learner.call(`/launches/${live.id}/join`,'POST',{pseudonym:'Marie Tremblay',code:live.code,joinKey:key});
    await peer.call(`/launches/${live.id}/join`,'POST',{pseudonym:'Alex Gagnon',code:live.code,joinKey:randomUUID()});
    const own=await learner.call('/participant/attendance');
    assert.equal(own.available,true);assert.equal(own.own.fullName,'Marie Tremblay');assert.ok(Date.parse(own.own.joinedAt));
    assert.equal(own.entries,undefined);assert.equal(own.count,undefined);assert.equal(JSON.stringify(own).includes('Alex Gagnon'),false);
    const db=(await pool.query('SELECT created_at FROM prc_private.participants WHERE id=$1',[first.participantId])).rows[0];
    assert.equal(own.own.joinedAt,new Date(db.created_at).toISOString());
    const resume=new Session();await resume.call(`/launches/${live.id}/join`,'POST',{pseudonym:'Ne pas remplacer',code:live.code,joinKey:key});
    assert.deepEqual((await resume.call('/participant/attendance')).own,own.own);
    assert.equal((await host.session.call(path)).count,2);
    await learner.call('/participant/attendance','POST',{fullName:'Autre nom'},405);
    await host.session.call(path,'POST',{},405);
    const sheet=await host.session.call(path);assert.equal(sheet.entries.length,2);assert.equal(sheet.finished,false);
    assert.equal((await host.session.call(`/launches/${live.id}`)).submissionCount,0);
    assert.equal(JSON.stringify(await host.session.call(`/launches/${live.id}/projection`)).includes('Marie Tremblay'),false);
    await learner.call(path,'GET',undefined,401);
    await host.session.call(`/launches/${live.id}/session`,'POST',{action:'present'});
    await host.session.call(`/launches/${live.id}/session`,'POST',{action:'open'});
    await save(learner,answer(item));await learner.call('/participant/submit','POST',{});
    assert.equal((await learner.call('/participant/response')).response.state,'submitted');
    assert.equal((await host.session.call(path)).count,2);
    await host.session.call(`/launches/${live.id}/close`,'POST',{});
    const late=new Session();await late.call(`/launches/${live.id}/join`,'POST',{pseudonym:'Après la fin',code:live.code,joinKey:randomUUID()},409);
    const after=new Session();await after.call(`/launches/${live.id}/join`,'POST',{pseudonym:'Reprise',code:live.code,joinKey:key});
    assert.deepEqual((await after.call('/participant/attendance')).own,own.own);
    const closed=await host.session.call(path);assert.equal(closed.finished,true);assert.equal(closed.count,2);assert.ok(closed.endedAt);
    // Transaction timestamps can differ from lock acquisition order: accepted joins remain present.
    await pool.query("UPDATE prc_private.launches SET closed_at=$1::timestamptz-interval '1 second' WHERE id=$2",[own.own.joinedAt,live.id]);
    assert.equal((await host.session.call(path)).count,2);
  });

  await t.test("one automatic attendance per multi-case synchronous session survives case changes and final closure",async()=>{
    const host=await newUser(),items=[];
    for(let i=0;i<2;i++){const item=await host.session.call('/prcs','POST',completeCase(),201);await createReference(host.session,item);items.push(item);}
    const lesson=await host.session.call('/teaching-sessions','POST',{name:'Présences synchrones',role:'students',deliveryMode:'synchronous',prcIds:items.map(item=>item.id)},201);
    const endpoint=`/teaching-sessions/${lesson.id}`,path=`/attendance/teaching-sessions/${lesson.id}`;
    const learner=new Session(),key=randomUUID();await learner.call(endpoint+'/join','POST',{pseudonym:'Marie Tremblay',code:lesson.code,joinKey:key});
    const own=(await learner.call('/participant/attendance')).own;
    for(let position=0;position<2;position++){
      const current=(await learner.call('/participant/teaching-session')).session.currentLaunchId;
      assert.equal((await host.session.call(path)).count,1);assert.deepEqual((await learner.call('/participant/attendance')).own,own);
      await host.session.call(`/launches/${current}/session`,'POST',{action:'present'});
      await host.session.call(`/launches/${current}/session`,'POST',{action:'open'});
      await save(learner,{...answer(items[position]),launchId:current});await learner.call('/participant/submit','POST',{launchId:current});
      await host.session.call(`/launches/${current}/close`,'POST',{});await host.session.call(`/launches/${current}/publish`,'POST',{});
      await host.session.call(endpoint+'/next','POST',{expectedPosition:position});
    }
    assert.equal((await host.session.call(path)).finished,true);
    const newcomer=new Session();await newcomer.call(endpoint+'/join','POST',{pseudonym:'Trop tard',code:lesson.code,joinKey:randomUUID()},409);
    const resume=new Session();await resume.call(endpoint+'/join','POST',{pseudonym:'Autre nom',code:lesson.code,joinKey:key});
    assert.deepEqual((await resume.call('/participant/attendance')).own,own);assert.equal((await host.session.call(path)).count,1);
    const report=(await learner.call('/participant/teaching-session')).report;assert.equal(report.own.score,26);assert.equal(report.maximum,30);
  });

  await t.test("attendance is unavailable for asynchronous students and experts, and needs no attendance migration",async()=>{
    const host=await newUser();const item=await host.session.call('/prcs','POST',completeCase(),201);await createReference(host.session,item);
    for(const options of [{role:'panel',sessionMode:'synchronous'},{role:'students',deliveryMode:'asynchronous'}]){
      const launch=await host.session.call(`/prcs/${item.id}/launches`,'POST',options,201);
      const person=new Session();await person.call(`/launches/${launch.id}/join`,'POST',{pseudonym:'Participant',code:launch.code,joinKey:randomUUID()});
      const view=await host.session.call(`/attendance/launches/${launch.id}`);assert.equal(view.available,false);assert.deepEqual(view.entries,[]);
      assert.equal((await person.call('/participant/attendance')).available,false);assert.equal((await person.call('/participant/attendance')).own,null);
    }
    const lesson=await host.session.call('/teaching-sessions','POST',{name:'Autonomie',role:'students',deliveryMode:'asynchronous',prcIds:[item.id]},201);
    assert.equal((await host.session.call(`/attendance/teaching-sessions/${lesson.id}`)).available,false);
    const launch=await host.session.call(`/prcs/${item.id}/launches`,'POST',{role:'students',deliveryMode:'synchronous'},201);
    await pool.query('ALTER TABLE prc_private.attendance_registers RENAME TO attendance_registers_legacy');
    try {assert.equal((await host.session.call(`/attendance/launches/${launch.id}`)).available,true);}finally{await pool.query('ALTER TABLE prc_private.attendance_registers_legacy RENAME TO attendance_registers');}
  });

  await t.test("simultaneous registration counts each student once, excludes post-closure arrivals and revokes private access",{timeout:10000},async()=>{
    const host=await newUser(),colleague=await newUser();const item=await host.session.call('/prcs','POST',completeCase(),201);await createReference(host.session,item);
    const launch=await host.session.call(`/prcs/${item.id}/launches`,'POST',{role:'students',deliveryMode:'synchronous'},201),path=`/attendance/launches/${launch.id}`;
    const people=Array.from({length:20},()=>new Session());
    await Promise.all(people.map((person,i)=>person.call(`/launches/${launch.id}/join`,'POST',{pseudonym:`Étudiant ${i}`,code:launch.code,joinKey:randomUUID()})));
    assert.equal((await host.session.call(path)).count,20);
    await host.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username,manageSessions:true});assert.equal((await colleague.session.call(path)).count,20);
    await host.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username,manageSessions:false});await colleague.session.call(path,'GET',undefined,404);
    const racing=new Session();
    const [joined]=await Promise.all([racing.call(`/launches/${launch.id}/join`,'POST',{pseudonym:'Arrivée concurrente',code:launch.code,joinKey:randomUUID()},[200,409]),host.session.call(`/launches/${launch.id}/close`,'POST',{})]);
    const after=await host.session.call(path);assert.equal(after.count,joined.participantId?21:20);
    const late=new Session();await late.call(`/launches/${launch.id}/join`,'POST',{pseudonym:'Après fermeture',code:launch.code,joinKey:randomUUID()},409);
    assert.equal((await host.session.call(path)).count,after.count);assert.equal((await host.session.call(`/launches/${launch.id}`)).submissionCount,0);
  });

  await t.test("teacher choice analysis is aggregate-only, counts definitive copies and keeps the frozen case and expert panel",async()=>{
    const host=await newUser(),stranger=await newUser(),colleague=await newUser();
    const item=await host.session.call('/prcs','POST',completeCase(),201);await createReference(host.session,item,2);
    const live=await host.session.call(`/prcs/${item.id}/launches`,'POST',{role:'students',deliveryMode:'asynchronous'},201);
    const path=`/launches/${live.id}/choice-analysis`;
    await anonymous.call(path,'GET',undefined,401);await stranger.session.call(path,'GET',undefined,404);
    let data=await host.session.call(path);assert.equal(data.submittedCount,0);assert.equal(data.panelTotal,2);assert.equal(data.main.length,4);assert.equal(data.alternative.length,4);
    const learners=[new Session(),new Session(),new Session(),new Session()];
    for(let i=0;i<4;i++)await learners[i].call(`/launches/${live.id}/join`,'POST',{pseudonym:`Identité privée choix ${i}`,code:live.code,joinKey:randomUUID()});
    await save(learners[0],answer(item));await learners[0].call('/participant/submit','POST',{});
    await save(learners[1],answer(item,true));await learners[1].call('/participant/submit','POST',{});
    await save(learners[2],{...answer(item),mainDiagnosticId:item.diagnostics[1].id,alternativeDiagnosticId:item.diagnostics[0].id});await learners[2].call('/participant/submit','POST',{});
    await save(learners[3],answer(item)); // Draft must not affect any count.
    const before=await learners[0].call('/participant/results');
    data=await host.session.call(path);assert.equal(data.participantCount,undefined);assert.equal(data.submittedCount,3);assert.equal(data.excludedCount,undefined);
    const main=data.main[0];assert.equal(main.count,1);assert.equal(main.percent,33.3);assert.equal(data.alternative[0].count,1);
    assert.equal(main.observations[0].count,1);assert.equal(main.observations[0].percent,100);assert.equal(main.observations[0].notSelected,undefined);
    assert.equal(main.panelCount,1);assert.equal(main.observations[0].panelPercent,100);
    assert.equal(data.alternative[0].observations[5].count,1);assert.equal(data.alternative[0].observations[5].percent,100);assert.equal(main.observations.length,20);
    assert.equal(data.copies,undefined);assert.equal(data.participants,undefined);assert.equal(JSON.stringify(data).includes('Identité privée choix'),false);
    await learners[0].call(path,'GET',undefined,401);
    assert.equal((await learners[0].call('/participant/results')).choiceAnalysis,undefined);
    assert.equal((await host.session.call(`/launches/${live.id}/projection`)).choiceAnalysis,undefined);
    const document=await host.session.call(`/prcs/${item.id}`);
    await host.session.call(`/prcs/${item.id}`,'PUT',{...document,name:'Nom modifié après lancement',scenario:'Scénario révisé',version:document.version,diagnostics:document.diagnostics.map((row:any)=>row.label)});
    data=await host.session.call(path);assert.equal(data.caseName,item.name);assert.equal(data.main[0].label,item.diagnostics[0].label);
    assert.equal((await learners[0].call('/participant/results')).score,before.score);
    await host.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username,manageSessions:true});assert.equal((await colleague.session.call(path)).submittedCount,3);
    await host.session.call(`/prcs/${item.id}/collaborators`,'POST',{username:colleague.username,manageSessions:false});await colleague.session.call(path,'GET',undefined,404);
    await host.session.call(`/launches/${live.id}/close`,'POST',{});await host.session.call(`/launches/${live.id}/publish`,'POST',{});
    const final=await host.session.call(path);assert.equal(final.status,'published');assert.deepEqual(final.main,data.main);assert.deepEqual(final.alternative,data.alternative);
  });

  await t.test("multi-case choice analysis remains separated by case and rejects expert collections",async()=>{
    const host=await newUser(),items=[];
    for(let i=0;i<2;i++){const item=await host.session.call('/prcs','POST',completeCase(),201);await createReference(host.session,item);items.push(item);}
    const lesson=await host.session.call('/teaching-sessions','POST',{name:'Analyse des choix',role:'students',deliveryMode:'asynchronous',prcIds:items.map(item=>item.id)},201);
    const learner=new Session();await learner.call(`/teaching-sessions/${lesson.id}/join`,'POST',{pseudonym:'Participant privé',code:lesson.code,joinKey:randomUUID()});
    const context=(await learner.call('/participant/teaching-session')).session;
    await save(learner,{...answer(items[0]),launchId:context.currentLaunchId});await learner.call('/participant/submit','POST',{launchId:context.currentLaunchId});
    const session=await host.session.call(`/teaching-sessions/${lesson.id}`);
    assert.equal((await host.session.call(`/launches/${session.cases[0].id}/choice-analysis`)).submittedCount,1);
    const next=await host.session.call(`/launches/${session.cases[1].id}/choice-analysis`);assert.equal(next.submittedCount,0);assert.equal(next.excludedCount,undefined);
    assert.equal(next.main[0].diagnosticId,items[1].diagnostics[0].id);
    const panel=await host.session.call(`/prcs/${items[0].id}/launches`,'POST',{role:'panel'},201);await host.session.call(`/launches/${panel.id}/choice-analysis`,'GET',undefined,400);
    const outsider=await newUser();await outsider.session.call(`/launches/${session.cases[0].id}/choice-analysis`,'GET',undefined,404);
  });

});
