import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {execFileSync,execSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {file,read,write,validateReport} from '../scripts/data.mjs';
import {emptyReport,previousWeek,memberPeriod,previousMonth} from '../site/calendar.mjs';
import {archiveReport,checkArchive,checkRollover,previousSnapshot} from '../scripts/archive.mjs';
import {memberPage} from '../site/views.mjs';
import {reportClipboard} from '../site/report.mjs';
import {weeklyStatus,claimReminder,claimResumeReminder,localMember} from '../scripts/reminder.mjs';
import {prepareResume} from '../scripts/resume.mjs';

const day='2027-01-04', login='Student';
const block={summary:'验证修复。',items:[{text:'核对 <b>版本</b> 和 [实验](demo)。',refs:[]}]};
const sample=(start='2026-12-21')=>({
  ...emptyReport(start.slice(0,7)),monthly:block,weeks:[{start,...block}]
});
function scratch(t) {
  const root=mkdtempSync(join(tmpdir(),'superstudents check '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function checkout(t) {
  const root=scratch(t);
  for (const part of ['scripts','site','.codex/hooks.json','.gitignore','.gitattributes','archive/README.md']) {
    cpSync(file(part),join(root,part),{recursive:true});
  }
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','--quiet');
  git('config','--local','superstudents.login',login);
  write(join(root,'data',login,'profile.json'),{login,id:1,resume:null});
  const report=join(root,'data',login,'report.json');
  write(report,sample());
  git('add','--','data');
  const base=git('write-tree');
  const clock=join(root,'clock.mjs');
  writeFileSync(clock,"import {mock} from 'node:test';mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-04T04:00:00Z')});");
  const run=(...args)=>execFileSync(process.execPath,['--no-warnings','--import',pathToFileURL(clock).href,...args],
    {cwd:root,encoding:'utf8',stdio:'pipe'});
  return {root,report,base,git,run,archive:join(root,'archive')};
}

test('last week stays Monday through Sunday even on a Sunday, New Year or a leap day',()=>{
  const parts=[{start:'2026-12-28',end:'2026-12-31'},{start:'2027-01-01',end:'2027-01-03'}];
  assert.deepEqual(previousWeek(day),parts);
  assert.deepEqual(previousWeek('2027-01-10'),parts);
  assert.deepEqual(previousWeek('2027-01-01'),[{start:'2026-12-21',end:'2026-12-27'}]);
  assert.deepEqual(previousWeek('2024-03-04'),[
    {start:'2024-02-26',end:'2024-02-29'},{start:'2024-03-01',end:'2024-03-03'}]);
});

test('reminders use only a matched local identity and respect opt-out',()=>{
  const member=settings=>localMember(k=>settings[k]||'',[login]);
  assert.equal(member({'user.name':'student'}),login);
  assert.equal(member({'user.name':'other','superstudents.login':'STUDENT'}),login);
  assert.equal(member({'user.name':'Student','superstudents.login':'Other'}),undefined);
  assert.equal(member({'user.name':'Student','superstudents.reminders':'off'}),undefined);
  assert.equal(member({}),undefined);
  assert.equal(claimReminder(undefined),undefined);
});

test('only missing periods prompt, only once per member per week, and a complete draft counts',t=>{
  const root=scratch(t);
  const record=join(root,'data',login,'report.json');
  write(record,sample('2027-01-01'));
  assert.equal(weeklyStatus(login,day,root).notified,false);
  assert.equal(existsSync(join(root,'.local')),false);
  const message=claimReminder(login,day,root);
  assert.match(message,/12月28日.*12月31日/);
  assert.doesNotMatch(message,/1月1日/);
  assert.equal(claimReminder(login,'2027-01-10',root),undefined);
  assert.ok(claimReminder('Another',day,root));
  assert.ok(claimReminder(login,'2027-01-11',root));
  write(join(root,'.local',login+'.draft.json'),sample('2027-01-04'));
  assert.equal(weeklyStatus(login,'2027-01-11',root).missing.length,0);
  archiveReport(login,sample('2026-12-28'),day,join(root,'archive'));
  assert.equal(weeklyStatus(login,day,root).missing.length,0);
});

test('a reported week never prompts on a fresh checkout, including a prior month before refresh',t=>{
  const root=scratch(t);
  write(join(root,'data',login,'report.json'),sample());
  assert.equal(claimReminder(login,'2027-01-01',root),undefined);
  archiveReport(login,sample(),'2027-01-01',join(root,'archive'));
  write(join(root,'data',login,'report.json'),emptyReport('2027-01'));
  assert.equal(claimReminder(login,'2027-01-01',root),undefined);
  assert.equal(existsSync(join(root,'.local')),false);
});

test('an unfinished draft does not silence the reminder, and this week cannot stand in for last week',t=>{
  const root=scratch(t);
  write(join(root,'data',login,'report.json'),sample('2027-01-11'));
  const draft=sample('2027-01-04');
  draft.weeks[0].items=[{text:'',refs:[]}];
  write(join(root,'.local',login+'.draft.json'),draft);
  assert.match(claimReminder(login,'2027-01-11',root),/1月4日.*1月10日/);
});

test('real repository hook commands handle nested paths and share an exclusive local marker',t=>{
  const {root,git}=checkout(t);
  write(join(root,'data',login,'report.json'),emptyReport('2026-12'));
  const {SessionStart,UserPromptSubmit}=read(join(root,'.codex','hooks.json')).hooks;
  const match=new RegExp(SessionStart[0].matcher);
  assert.ok(match.test('startup') && match.test('resume') && !match.test('compact'));
  const invoke=event=>execSync(event[0].hooks[0].command,{
    input:'{"prompt":"private prompt text"}',cwd:join(root,'data',login),encoding:'utf8',stdio:'pipe'
  }).trim();
  const reply=JSON.parse(invoke(SessionStart));
  assert.deepEqual(Object.keys(reply),['systemMessage']);
  assert.match(reply.systemMessage,/\$student-report/);
  assert.match(reply.systemMessage,/\$student-resume/);
  assert.ok(!reply.systemMessage.includes('private prompt'));
  assert.equal(invoke(UserPromptSubmit),'');
  const folder=join(root,'.local','reminders',login);
  assert.equal(readdirSync(folder).length,1);
  assert.match(readFileSync(join(folder,readdirSync(folder)[0]),'utf8'),/^\d{4}-\d\d-\d\d\n$/);
  assert.equal(git('ls-files','--others','--exclude-standard','.local'),'');
  git('config','--local','superstudents.reminders','false');
  assert.equal(invoke(UserPromptSubmit),'');
});

test('the résumé reminder works independently of the weekly one, once per month, and respects personal drafts',t=>{
  const {root,report}=checkout(t);
  const enabled=()=>'';
  const date='2026-12-28';
  assert.equal(claimReminder(login,date,root),undefined);
  assert.equal(claimResumeReminder(login,date,root,()=>'false'),undefined);
  assert.match(claimResumeReminder(login,date,root,enabled),/\$student-resume/);
  assert.equal(claimResumeReminder(login,'2026-12-31',root,enabled),undefined);
  const initial=prepareResume(login,root,date);
  assert.equal(initial.existing,false);
  writeFileSync(initial.draft,'个人改写','utf8');
  const before=read(initial.source);
  assert.equal(prepareResume(login,root,date).source,initial.source);
  const next=read(report);
  next.monthly.items[0].text='已核实的新结果。';
  write(report,next);
  const revised=prepareResume(login,root,date);
  assert.notEqual(revised.source,initial.source);
  assert.deepEqual(read(initial.source),before);
  assert.equal(readFileSync(initial.draft,'utf8'),'个人改写');
  assert.match(claimResumeReminder(login,day,root,enabled),/已有简历/);
  assert.equal(claimResumeReminder(login,'2027-02-01',root,enabled),undefined);
  write(join(root,'data',login,'profile.json'),{login,id:1,resume:{pushedAt:'2026-02-01T00:00:00Z'}});
  assert.match(claimResumeReminder(login,'2027-02-01',root,enabled),/超过半年/);
});

test('local notes and private review bind to the draft, and only reviewed text reaches the site and résumé',t=>{
  const {root,run,report,git}=checkout(t);
  const cli=(...args)=>run('scripts/report.mjs',args[0],login,'--offline',...args.slice(1));
  const local=ext=>join(root,'.local',login+'.'+ext);
  cli('draft');
  write(local('2027-01.notes.json'),[{date:'2027-01-02',kind:'讨论',text:'整理实验结论。',raw:'仅供回想'}]);
  cli('notes');
  const draft=read(local('draft.json'));
  draft.evidence.ref={date:'2027-01-02',private:true,title:'私有仓库记录',url:'https://github.com/team/demo/pull/2'};
  for (const b of [draft.monthly,draft.weeks[0]]) b.items[0].refs=['ref'];
  write(local('draft.json'),draft);
  write(local('sources.json'),{sources:draft.evidence,privateTitles:{ref:'仅供核对的原文'}});
  const first=cli('privacy');
  assert.doesNotMatch(first,/仅供回想|仅供核对|team\/demo/);
  assert.match(readFileSync(local('privacy.html'),'utf8'),/仅供核对的原文/);
  assert.throws(()=>cli('save'),/逐项核对/);
  cli('omit','--ref=ref');
  assert.throws(()=>cli('save',first.match(/--reviewed=\w+/)[0]),/逐项核对/);
  cli('save',cli('privacy').match(/--reviewed=\w+/)[0],'--draft-resume');
  run('scripts/build.mjs');
  for (const path of [report,local('resume.md'),join(root,'dist','static','data.mjs')]) {
    const text=readFileSync(path,'utf8');
    assert.match(text,/整理实验结论/);
    assert.doesNotMatch(text,/仅供回想|仅供核对|team\/demo/);
  }
  assert.equal(git('ls-files','--others','--exclude-standard','.local'),'');
});

test('saving a report normally leaves the student in control of when to start a résumé',t=>{
  const {root,run}=checkout(t);
  run('scripts/report.mjs','draft',login,'--offline');
  write(join(root,'.local',login+'.draft.json'),sample('2027-01-01'));
  run('scripts/report.mjs','save',login);
  assert.equal(existsSync(join(root,'.local',login+'.resume.md')),false);
  assert.equal(existsSync(join(root,'.local','resumes')),false);
  run('scripts/resume.mjs',login);
  assert.equal(existsSync(join(root,'.local',login+'.resume.md')),true);
});

test('archives preserve evidence and escape untrusted prose without including private candidate titles',t=>{
  const root=scratch(t), report=sample();
  report.evidence.x={title:'私有仓库记录',url:'https://github.com/example/demo/pull/12',date:'2026-12-22',private:true};
  report.daily={'2026-12-22':'对照测试结果。'};
  report.weeks[0].items=[{text:'完成验证。',refs:['x']}];
  const dir=archiveReport(login,report,day,root);
  const md=readFileSync(join(dir,'README.md'),'utf8');
  assert.ok(md.includes('对照测试结果。') && md.includes(report.evidence.x.url) && md.includes('需权限'));
  assert.doesNotMatch(md,/<b>|\[实验\]\(demo\)/);
  assert.deepEqual(read(join(dir,'report.json')),report);
  assert.equal(archiveReport(login,report,day,root),dir);
  assert.throws(()=>archiveReport(login,sample(),day,root),/归档冲突/);
  assert.deepEqual(read(join(dir,'report.json')),report);
  assert.throws(()=>archiveReport(login,sample('2027-01-01'),day,root),/已结束/);
  assert.throws(()=>archiveReport('../bad',report,day,root),/成员/);
  checkArchive(day,root);
  write(join(dir,'draft.json'),{});
  assert.throws(()=>checkArchive(day,root),/非报告/);
});

test('refresh archives all members before rollover and isolates each previous snapshot from the homepage',t=>{
  const {root,report,archive,base,run}=checkout(t);
  const old=read(report);
  write(join(root,'data','Student2','profile.json'),{login:'Student2',id:2,resume:null});
  write(join(root,'data','Student2','report.json'),sample('2026-12-28'));
  const collision=join(archive,'2026-12','Student2','report.json');
  write(collision,sample());
  assert.throws(()=>run('scripts/refresh.mjs'),/归档冲突/);
  assert.deepEqual(read(report),old);
  write(collision,sample('2026-12-28'));
  run('scripts/refresh.mjs');
  run('scripts/check.mjs','--base',base);
  assert.deepEqual(read(report),emptyReport('2027-01'));
  const archived=join(archive,'2026-12',login,'report.json');
  assert.deepEqual(read(archived),old);
  assert.equal(run('scripts/refresh.mjs'),'');
  run('scripts/build.mjs');
  assert.equal(existsSync(join(root,'dist','archive')),false);
  assert.doesNotMatch(readFileSync(join(root,'dist','static','data.mjs'),'utf8'),/验证修复|2026-12/);
  const page=readFileSync(join(root,'dist','members',login,'index.html'),'utf8');
  assert.deepEqual(JSON.parse(page.match(/id="snapshot" type="application\/json">(.*?)<\/script>/)[1]),old);
  assert.doesNotMatch(page,/<b>版本|2026-12-28/);
  assert.doesNotMatch(readFileSync(join(root,'dist','index.html'),'utf8'),/id="snapshot"|验证修复/);
  write(archived,sample('2026-12-14'));
  assert.throws(()=>checkRollover(base,[{login,report:read(report)}],day,archive,root),/完整归档/);
});

test('one previous month remains available during rollover, without fallback to older records',()=>{
  const old=sample(), current=emptyReport('2027-01');
  assert.equal(previousMonth('2024-03-31'),'2024-02');
  assert.equal(previousMonth(day),'2026-12');
  assert.deepEqual(memberPeriod(old,null,day,'2026-12'),{view:'snapshot',report:old});
  assert.deepEqual(memberPeriod(old,null,day,null),{view:'current',report:current});
  assert.equal(memberPeriod(current,old,day,'2026-12').report,old);
  assert.equal(memberPeriod(current,old,day,'2026-11').view,'unavailable');
  assert.equal(memberPeriod(current,old,day,'../../').view,'unavailable');
  const later=memberPeriod(old,old,'2027-02-01','2027-01');
  assert.deepEqual(later,{view:'snapshot',report:current});
  assert.match(memberPage({login,id:1,resume:null,report:later.report},'2027-02-01',later.view),/2027年1月还没有工作记录/);
});

test('snapshot merges only for display, including late weeks with colliding IDs and non-code work',t=>{
  const root=scratch(t),original=sample(),late={...sample('2026-12-28'),monthly:null};
  const entries=[original,late];
  for (const [i,r] of entries.entries()) {
    const date=r.weeks[0].start;
    r.evidence.ref={title:'测试',date,url:'https://github.com/demo/project/issues/'+(i+1)};
    r.weeks[0].items=[{text:'验证 '+i,refs:['ref']}];
    r.daily={[date]:'调研结果 '+i};
    if (r.monthly) r.monthly={...block,items:r.weeks[0].items};
    archiveReport(login,r,day,root,i?date:'');
  }
  const member={login,id:1,resume:null,report:emptyReport('2027-01')};
  const report=previousSnapshot(member,day,root);
  assert.equal(previousSnapshot(member,'2027-03-01',root),null);
  assert.equal(report.weeks.length,2);
  assert.deepEqual(read(join(root,'2026-12',login,'report.json')),original);
  const merged={...member,report};
  const html=memberPage(merged,day,'snapshot');
  assert.match(html,/上月工作/);
  assert.match(html,/上月周报/);
  assert.match(html,/调研结果 1/);
  assert.doesNotMatch(html,/本周工作|本月工作/);
  assert.match(reportClipboard(merged,'month').text,/补记/);
  assert.equal(reportClipboard(merged,'month').count,2);
  for (const r of entries) {
    const clip=reportClipboard(merged,r.weeks[0].start);
    assert.equal(clip.count,1);
    assert.ok(clip.html.includes(r.evidence.ref.url));
  }
});

test('same-week additions extend the snapshot without replacing daily notes or reusing evidence IDs',t=>{
  const root=scratch(t),start='2026-12-21',member={login,report:emptyReport('2027-01')};
  function record(date,n) {
    const items=[{text:'工作 '+n,refs:['ref']}];
    return {...sample(start),monthly:n===1?{...block,items}:null,weeks:[{start,...block,items}],
      daily:{[date]:'记录 '+n},evidence:{ref:{date,title:'测试',url:'https://github.com/demo/project/pull/'+n}}};
  }
  const original=record(start,1),extra=record('2026-12-22',2);
  archiveReport(login,original,day,root);
  const dir=archiveReport(login,extra,day,root,start);
  const report=previousSnapshot(member,day,root);
  assert.equal(report.weeks.length,1);
  assert.equal(report.weeks[0].summary,original.weeks[0].summary);
  assert.deepEqual(report.daily,{...original.daily,...extra.daily});
  assert.equal(reportClipboard({...member,report},start).count,2);
  assert.equal(reportClipboard({...member,report},'month').count,2);
  assert.deepEqual(read(join(dir,'report.json')),original);
  write(join(dir,start+'.json'),record(start,2));
  assert.throws(()=>previousSnapshot(member,day,root),/每日记录冲突/);
});

test('a missed archived week can be added without editing the original archive or active report',t=>{
  const {root,report,archive,run}=checkout(t);
  run('scripts/refresh.mjs');
  const past=join(archive,'2026-12',login,'report.json');
  const cli=cmd=>run('scripts/report.mjs',cmd,login,'--supplement','--offline');
  cli('draft');
  const draft=join(root,'.local',login+'.2026-12-28.draft.json');
  assert.deepEqual(read(draft),emptyReport('2026-12'));
  const extra={...sample('2026-12-28'),monthly:null};
  write(draft,{...extra,daily:{'2026-12-22':'不属于那周'}});
  assert.throws(()=>cli('save'),/指定周/);
  assert.ok(existsSync(draft));
  assert.throws(()=>validateReport(extra,day),/同步更新月报/);
  write(draft,extra);
  cli('save');
  assert.match(cli('review'),/验证修复/);
  assert.throws(()=>cli('draft'),/补记过了/);
  assert.deepEqual(read(past),sample());
  assert.deepEqual(read(report),emptyReport('2027-01'));
  assert.deepEqual(read(join(archive,'2026-12',login,'2026-12-28.json')),extra);
  assert.deepEqual(weeklyStatus(login,day,root).missing,[{start:'2027-01-01',end:'2027-01-03'}]);
  checkArchive(day,archive);
});
