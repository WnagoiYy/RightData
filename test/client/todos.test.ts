import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from '../../client/node_modules/dayjs/dayjs.min.js';
import { quickTodo, toggleTask, inView, reorder } from '../../client/src/features/collaboration/todos.ts';

const now=dayjs('2026-12-16 10:00');
test('quick entry parses relative dates without assigning a list to smart filters',()=>{
  const task=quickTodo('明天下午3点半 核对数据','today',now);
  assert.equal(task.due,'2026-12-17 15:30');
  assert.equal(task.title,'核对数据');
  assert.equal(task.remind,true);
  assert.equal(task.list,'');
  assert.equal(inView(task,'week',now),true);
  assert.equal(inView(task,'today',now),false);
  assert.equal(inView(task,'today',now.add(2,'day')),true);
  assert.equal(inView({...task,done:true},'today',now.add(2,'day')),false);
  assert.equal(inView(task,'week',now.subtract(6,'day')),false);
});
test('recurrence creates one future occurrence with fresh subtask ids',()=>{
  const task=quickTodo('回访','custom',now);
  task.due='2026-12-10 09:00';
  task.repeat='day';
  task.steps=[{id:'step',title:'确认',done:true}];
  const [next,done]=toggleTask([task],task,now);
  assert.equal(done.done,true);
  assert.equal(next.due,'2026-12-17 09:00');
  assert.equal(next.steps[0].done,false);
  assert.notEqual(next.steps[0].id,'step');
  assert.equal(next.list,'custom');
  assert.equal(next.repeat,'day');
  assert.equal(done.repeat,'');
  assert.deepEqual(reorder([next,done],done.id,next.id),[done,next]);
});
