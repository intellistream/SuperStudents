import {execFileSync} from 'node:child_process';
import {lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {file, json, loginRE, read, validateReport} from './data.mjs';
import {emptyReport, monthOf, previousMonth, weekOf} from '../site/calendar.mjs';
import {activityByDay, dayLong, monthLong, weekLabel, asRepo, sourceLabel} from '../site/report.mjs';

// GitHub renders each member's README. Keep the original structured record
// alongside it, and never interpret untrusted report text as Markdown or HTML.
const plain = text => text.replace(/[&<>!*_~\[\]\\`#|]/g, c=>'&#'+c.codePointAt(0)+';');
function markdown(login, report, day, supplement) {
  const title=login+' · '+monthLong(report.month)+(supplement?' · 周报补记':'');
  const lines = ['# '+title, '', '[完整记录]('+(supplement||'report')+'.json)', ''];
  function section(heading, block) {
    lines.push('## '+heading, '', plain(block.summary), '');
    for (const item of block.items) lines.push('- '+plain(item.text));
    lines.push('');
  }
  if (report.monthly) section('月报',report.monthly);
  for (const week of [...report.weeks].sort((a,b)=>a.start.localeCompare(b.start))) {
    section('周报 · '+weekLabel(weekOf(week.start)),week);
  }
  const days=activityByDay(report,day);
  if (days.size) lines.push('## 每日记录与链接','');
  for (const {date,note,links} of days.values()) {
    lines.push('- **'+dayLong(date)+'** '+plain(note || '相关记录'));
    for (const link of links) {
      const label = link.private ? '私有仓库 · 需权限' : asRepo(link);
      lines.push('  - ['+plain(label+' · '+sourceLabel(link))+']('+link.url+')');
    }
  }
  if (!days.size && !report.weeks.length && !report.monthly) lines.push('本月没有工作记录。');
  return lines.join('\n').trimEnd()+'\n';
}

function snapshot(login, report, day, root, supplement='') {
  if (!loginRE.test(login)) throw new Error('归档成员无效');
  validateReport(report,day,supplement);
  if (report.month>=monthOf(day)) throw new Error('仅归档已结束的月份');
  const dir=join(root,report.month,login);
  return {dir, entries:[
    [join(dir,(supplement||'report')+'.json'),json(report)],
    [join(dir,(supplement||'README')+'.md'),markdown(login,report,day,supplement)]
  ]};
}

// A retry can finish a partially written pair, but never replace a different
// snapshot. Any conflict leaves the active report or the local draft intact.
export function archiveReport(login, report, day, root=file('archive'), supplement='') {
  const {dir,entries}=snapshot(login,report,day,root,supplement);
  for (const part of [root,join(root,report.month),dir]) {
    mkdirSync(part,{recursive:true});
    if (!lstatSync(part).isDirectory()) throw new Error('归档路径不是普通目录');
  }
  for (const [path,content] of entries) {
    try { writeFileSync(path,content,{flag:'wx'}); }
    catch (error) {
      if (error.code!=='EEXIST') throw error;
      if (!lstatSync(path).isFile() || readFileSync(path,'utf8')!==content) {
        throw new Error('归档冲突，原记录已保留，请先核对 '+path);
      }
    }
  }
  return dir;
}

// Construct a read-only view from exactly one calendar month. A late week is
// stored separately and may have reused a short reference from the original.
export function previousSnapshot({login,report}, day, root=file('archive')) {
  if (!loginRE.test(login)) throw new Error('归档成员无效');
  const month=previousMonth(day);
  const dir=join(root,month,login);
  const active=report.month===month ? report : null;
  if (!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return active;
  const names=readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>entry.name).sort();
  const readMonth=(stem,extra='')=>{
    const row=read(join(dir,stem+'.json'));
    validateReport(row,day,extra);
    if (row.month!==month) throw new Error('归档月份与目录不匹配');
    return row;
  };
  const original=names.includes('report.json') ? readMonth('report') : active;
  const result=structuredClone(original || emptyReport(month));
  for (const name of names.filter(n=>/^\d{4}-\d\d-\d\d\.json$/.test(n))) {
    const start=name.slice(0,10);
    const extra=readMonth(start,start);
    const existing=result.weeks.find(w=>w.start===start);
    // Only extend the in-memory view. Never replace archived notes or evidence.
    if (existing && Object.entries(extra.daily || {}).some(([date,text])=>
      Object.hasOwn(result.daily || {},date) && result.daily[date]!==text)) {
      throw new Error('补记与已有每日记录冲突 '+start);
    }
    const ids=new Map();
    for (const [key,entry] of Object.entries(extra.evidence)) {
      const found=Object.entries(result.evidence).find(([,s])=>s.url.toLowerCase()===entry.url.toLowerCase());
      if (found && (entry.date!==found[1].date || entry.private!==found[1].private)) {
        throw new Error('补记链接的日期或可见性冲突 '+start);
      }
      const id=found?.[0] || start+'.'+key;
      ids.set(key,id);
      if (!found) result.evidence[id]=entry;
    }
    const [week]=extra.weeks;
    const items=week.items.map(item=>({...item,refs:item.refs.map(id=>ids.get(id))}));
    if (existing) {
      existing.items.push(...items.map(item=>({...item,text:'补记 · '+item.text})));
    } else {
      result.weeks.push({...week,items,supplement:true});
    }
    result.daily={...extra.daily,...result.daily};
    if (result.monthly) result.monthly.items.push(...items.map(item=>({
      ...item,text:'补记 · '+weekLabel(weekOf(start))+' · '+item.text
    })));
  }
  return result;
}

export function checkArchive(day, root=file('archive')) {
  for (const month of readdirSync(root,{withFileTypes:true})) {
    if (month.name==='README.md' && month.isFile()) continue;
    if (!month.isDirectory() || !/^\d{4}-\d{2}$/.test(month.name)) throw new Error('归档应按月份存放');
    const monthDir=join(root,month.name);
    for (const member of readdirSync(monthDir,{withFileTypes:true})) {
      if (!member.isDirectory() || !loginRE.test(member.name)) throw new Error('归档应按成员存放');
      const dir=join(monthDir,member.name);
      const files=readdirSync(dir,{withFileTypes:true});
      for (const item of files) {
        if (!item.isFile() || !/^(?:report\.json|README\.md|\d{4}-\d{2}-\d{2}\.(?:md|json))$/.test(item.name)) {
          throw new Error('归档中存在非报告文件 '+item.name);
        }
        const stem=item.name.split('.')[0];
        const source=join(dir,(stem==='README'?'report':stem)+'.json');
        if (!lstatSync(source,{throwIfNoEntry:false})?.isFile()) throw new Error('缺少归档原始记录 '+source);
        if (!item.name.endsWith('.json')) continue;
        const report=read(source);
        const extra=stem==='report'?'':stem;
        validateReport(report,day,extra);
        if (report.month!==month.name || report.month>=monthOf(day)) throw new Error('归档月份错误 '+source);
        if (!lstatSync(join(dir,(extra||'README')+'.md'),{throwIfNoEntry:false})?.isFile()) {
          throw new Error('缺少归档 Markdown '+source);
        }
      }
    }
  }
}

// Check the version on the target branch, even if a contributor edited JSON
// by hand instead of using the normal refresh or save command.
export function checkRollover(base, members, day, root=file('archive'), cwd=file()) {
  if (base!=='HEAD' && !/^[a-f0-9]{40}$/.test(base)) throw new Error('无效的归档对照版本');
  const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:16*1024*1024});
  const tracked=new Set(git('ls-tree','-r','--name-only',base,'--','data').trim().split('\n'));
  for (const {login,report} of members) {
    const source='data/'+login+'/report.json';
    if (!tracked.has(source)) continue;
    const before=JSON.parse(git('show',base+':'+source).replace(/^\uFEFF/,''));
    if (before.month===report.month) continue;
    if (before.month>report.month) throw new Error(login+' 报告月份不能回退');
    const {entries}=snapshot(login,before,day,root);
    for (const [path,content] of entries) {
      if (!lstatSync(path,{throwIfNoEntry:false})?.isFile() || readFileSync(path,'utf8')!==content) {
        throw new Error(login+' 切月前需完整归档 '+before.month+' 的报告，缺失或不匹配 '+path);
      }
    }
  }
}
