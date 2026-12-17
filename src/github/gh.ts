import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

// What a running `gh` command tells: each line it prints, as it prints it,
// then its exit, once, with its exit code, null when a signal ended it.
export type GhHeard = {
  stdout(line: string): void;
  stderr(line: string): void;
  exit(code: number | null): void;
}

// Runs a command of the gh CLI. Tests swap in a fake process.
export type Gh = {
  run(args: string[], heard: GhHeard): { kill(): void };
}

// The processes running now, set up by the first one: each is killed when this
// process exits, so a crash leaves no listener behind.
let running: Set<ChildProcess> | undefined

function runningProcesses (): Set<ChildProcess> {
  if (running !== undefined) return running
  const children = (running = new Set<ChildProcess>())
  process.once('exit', () => {
    for (const child of children) child.kill()
  })
  return children
}

// The gh CLI, talking to github.com.
export function ghCLI (): Gh {
  return {
    run (args, heard) {
      const child = spawn('gh', args, {
        env: { ...process.env, GH_HOST: 'github.com' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const children = runningProcesses()
      children.add(child)
      // Such as when gh is not installed. Told as gh tells its own errors.
      child.on('error', (error) => heard.stderr(error.message))
      // Comes after every line, and after an error starting gh too.
      child.on('close', (code) => {
        children.delete(child)
        heard.exit(code)
      })
      // It has neither when this process has no file descriptors left for
      // them, though Node's types say otherwise.
      const { stdout, stderr }: Partial<ChildProcess> = child
      if (stdout) createInterface({ input: stdout }).on('line', heard.stdout)
      if (stderr) createInterface({ input: stderr }).on('line', heard.stderr)
      return { kill: () => { child.kill() } }
    },
  }
}

// How long gh gets to answer, as it sets no limit itself. More than it takes
// to give up connecting, which is 30 seconds.
export const ANSWER_LIMIT_SECONDS = 60

// Runs a `gh` command to its end, giving what it printed. Fails with its
// error output when it fails, and stops it when it does not end in time.
export function ghOutput (gh: Gh, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const output: string[] = []
    const errors: string[] = []
    const limit = setTimeout(() => {
      reject(new Error(`gh ${args.join(' ')} did not end within ${ANSWER_LIMIT_SECONDS} seconds`))
      command.kill()
    }, ANSWER_LIMIT_SECONDS * 1000)
    const command = gh.run(args, {
      stdout: (line) => output.push(line),
      stderr: (line) => errors.push(line),
      exit (code) {
        clearTimeout(limit)
        if (code === 0) resolve(output.join('\n'))
        else reject(new Error(`gh ${args.join(' ')} failed: ${errors.join('\n')}`))
      },
    })
  })
}
