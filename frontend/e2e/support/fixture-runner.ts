import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export interface E2EUserCredentials {
  username: string;
  email: string;
  password: string;
}

export function generateE2ECredentials(): E2EUserCredentials {
  const id = randomBytes(8).toString('hex');
  return {
    username: `nanika_e2e_vue_${id}`,
    email: `nanika_e2e_vue_${id}@example.test`,
    password: `Password-${randomBytes(16).toString('base64url')}!Aa1`,
  };
}

export function fixtureExecutable(): string {
  const override = process.env.NANIKA_E2E_FIXTURE_EXE;
  if (override && existsSync(override)) return override;

  const candidates =
    process.platform === 'win32'
      ? [
          '../backend/build/nanika_e2e_fixture.exe',
          '../backend/build/Debug/nanika_e2e_fixture.exe',
          '../backend/build/Release/nanika_e2e_fixture.exe',
          '../../backend/build/nanika_e2e_fixture.exe',
          '../../backend/build/Debug/nanika_e2e_fixture.exe',
          '../../backend/build/Release/nanika_e2e_fixture.exe',
          '../backend/build-e2e/nanika_e2e_fixture.exe',
          '../../backend/build-e2e/nanika_e2e_fixture.exe',
        ]
      : [
          '../backend/build/nanika_e2e_fixture',
          '../backend/build-e2e/nanika_e2e_fixture',
          '../../backend/build/nanika_e2e_fixture',
          '../../backend/build-e2e/nanika_e2e_fixture',
        ];

  const found = candidates.map((p) => resolve(process.cwd(), p)).find(existsSync);
  if (!found) {
    throw new Error(
      'E2E fixture executable not found. Build with BUILD_TESTS=ON and target nanika_e2e_fixture.',
    );
  }
  return found;
}

export function fixtureStorage(): { path: string; identity: string } {
  const configuredPath = process.env.NANIKA_E2E_STORAGE_PATH;
  const identity = process.env.NANIKA_E2E_STORAGE_ID;
  if (
    !configuredPath ||
    !isAbsolute(configuredPath) ||
    !identity ||
    !/^[0-9a-f]{64}$/.test(identity)
  ) {
    throw new Error('An isolated E2E storage path and identity are required.');
  }

  const path = resolve(configuredPath);
  try {
    const root = lstatSync(path);
    const markerPath = join(path, '.nanika-e2e-storage-id');
    const marker = lstatSync(markerPath);
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      !marker.isFile() ||
      marker.isSymbolicLink() ||
      readFileSync(markerPath, 'utf8').trim() !== identity
    ) {
      throw new Error();
    }
  } catch {
    throw new Error('The configured E2E storage identity does not match.');
  }
  return { path, identity };
}

export async function runFixture(
  command: 'provision' | 'cleanup',
  payload: Record<string, unknown>,
): Promise<unknown> {
  const executable = fixtureExecutable();
  const storage = fixtureStorage();
  const configuredCwd = process.env.NANIKA_E2E_FIXTURE_CWD;
  const cwd = configuredCwd ? resolve(configuredCwd) : dirname(executable);

  return new Promise((resolvePromise, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [command], {
        cwd,
        env: {
          ...process.env,
          NANIKA_E2E_FIXTURE: '1',
          NANIKA_E2E_STORAGE_PATH: storage.path,
          NANIKA_E2E_STORAGE_ID: storage.identity,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      reject(new Error(`E2E fixture ${command} could not start`));
      return;
    }

    let output = '';
    let stderr = '';
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const succeed = (value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };

    const timer = setTimeout(() => {
      child.kill();
      fail(new Error(`E2E fixture ${command} timed out`));
    }, 15_000);

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });

    child.on('error', (err) => {
      fail(new Error(`E2E fixture ${command} could not start: ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        fail(new Error(`E2E fixture ${command} failed with code ${code}: ${stderr}`));
        return;
      }
      try {
        succeed(JSON.parse(output.trim()));
      } catch {
        fail(new Error(`E2E fixture ${command} returned invalid JSON: ${output}`));
      }
    });

    child.stdin?.end(JSON.stringify(payload));
  });
}
