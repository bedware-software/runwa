import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FROM_TASK_ARG,
  computeDesiredState,
  decideLaunch,
  parseTaskXml,
  taskCarriesMarker,
  taskMatches,
  type LaunchContext,
  type TaskInfo
} from '../src/main/startup-plan.ts'

const EXE = 'C:\\Users\\me\\AppData\\Local\\Programs\\Runwa\\Runwa.exe'

test('mode matrix: off · off — nothing', () => {
  assert.deepEqual(computeDesiredState({ startAtLogin: false, runAsAdmin: false }), {
    runKey: false,
    scheduledTask: null
  })
})

test('mode matrix: start at login only — the Run key, no task', () => {
  assert.deepEqual(computeDesiredState({ startAtLogin: true, runAsAdmin: false }), {
    runKey: true,
    scheduledTask: null
  })
})

test('mode matrix: run as admin only — a task without a logon trigger', () => {
  assert.deepEqual(computeDesiredState({ startAtLogin: false, runAsAdmin: true }), {
    runKey: false,
    scheduledTask: { logonTrigger: false }
  })
})

test('mode matrix: both — a task with a logon trigger and no Run key', () => {
  assert.deepEqual(computeDesiredState({ startAtLogin: true, runAsAdmin: true }), {
    runKey: false,
    scheduledTask: { logonTrigger: true }
  })
})

// What `schtasks /Query /TN Runwa-Startup /XML` printed for the task an
// older build registered.
const OLD_TASK_XML = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Settings>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
  </Settings>
  <Triggers>
    <LogonTrigger>
      <UserId>PC\\me</UserId>
    </LogonTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>${EXE}</Command>
    </Exec>
  </Actions>
</Task>`

const NEW_TASK_XML = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Settings>
    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${EXE}</Command>
      <Arguments>${FROM_TASK_ARG}</Arguments>
    </Exec>
  </Actions>
</Task>`

test('parseTaskXml reads an older build’s task', () => {
  assert.deepEqual(parseTaskXml(OLD_TASK_XML), {
    command: EXE,
    arguments: '',
    logonTrigger: true,
    multipleInstances: 'IgnoreNew'
  })
})

test('parseTaskXml reads a task without a trigger, and rejects non-XML', () => {
  const t = parseTaskXml(NEW_TASK_XML)
  assert.equal(t?.logonTrigger, false)
  assert.equal(t?.arguments, FROM_TASK_ARG)
  assert.equal(parseTaskXml('ERROR: The system cannot find the file specified.'), null)
})

test('an older build’s task is not usable for a launch and gets replaced', () => {
  const old = parseTaskXml(OLD_TASK_XML)
  assert.equal(taskCarriesMarker(old), false)
  assert.equal(taskMatches(old, { logonTrigger: true }, EXE), false)
})

test('taskMatches: trigger, instances policy and path all count', () => {
  const t = parseTaskXml(NEW_TASK_XML) as TaskInfo
  assert.equal(taskMatches(t, { logonTrigger: false }, EXE), true)
  assert.equal(taskMatches(t, { logonTrigger: false }, EXE.toUpperCase()), true)
  assert.equal(taskMatches(t, { logonTrigger: true }, EXE), false)
  assert.equal(taskMatches(t, { logonTrigger: false }, 'D:\\Runwa\\Runwa.exe'), false)
  assert.equal(taskMatches({ ...t, multipleInstances: 'IgnoreNew' }, { logonTrigger: false }, EXE), false)
  assert.equal(taskMatches(t, null, EXE), false)
  assert.equal(taskMatches(null, null, EXE), true)
  assert.equal(taskMatches(null, { logonTrigger: true }, EXE), false)
})

test('taskMatches skips a path the console code page mangled', () => {
  const t = parseTaskXml(NEW_TASK_XML) as TaskInfo
  const mangled = { ...t, command: 'C:\\Users\\???????\\Runwa.exe' }
  assert.equal(taskMatches(mangled, { logonTrigger: false }, 'C:\\Users\\Дмитрий\\Runwa.exe'), true)
})

const BASE: LaunchContext = {
  platform: 'win32',
  packaged: true,
  elevated: false,
  runAsAdmin: true,
  fromTask: false
}
const decide = (ctx: Partial<LaunchContext>, usable = true) => {
  let asked = false
  const d = decideLaunch({ ...BASE, ...ctx }, () => {
    asked = true
    return usable
  })
  return { d, asked }
}

test('relaunch: no full token, run as admin on, task usable → through the task', () => {
  assert.equal(decide({}).d, 'run-task')
})

test('relaunch: no usable task → UAC, the old way', () => {
  assert.equal(decide({}, false).d, 'runas')
})

test('relaunch: already elevated, or run as admin off → start normally, no schtasks call', () => {
  for (const ctx of [{ elevated: true }, { runAsAdmin: false }]) {
    const { d, asked } = decide(ctx)
    assert.equal(d, 'continue')
    assert.equal(asked, false)
  }
})

test('relaunch: came through the task without the full token → no loop', () => {
  assert.deepEqual(decide({ fromTask: true }), { d: 'continue', asked: false })
})

test('relaunch: dev runs and other platforms never relaunch', () => {
  assert.equal(decide({ packaged: false }).d, 'continue')
  assert.equal(decide({ platform: 'darwin' }).d, 'continue')
})
