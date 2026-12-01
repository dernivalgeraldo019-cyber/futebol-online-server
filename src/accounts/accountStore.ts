import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type Character = 'B' | 'J' | 'N' | 'D';

export interface AccountProgress {
  level: number;
  xp: number;
  goals: number;
  wins: number;
  coins: number;
}

export interface PublicAccount {
  id: string;
  name: string;
  character: Character;
  progress: AccountProgress;
  createdAt: string;
  updatedAt: string;
}

interface StoredAccount extends PublicAccount {
  recoveryHash: string;
  authHash: string;
}

const DEFAULT_PROGRESS: AccountProgress = { level: 1, xp: 0, goals: 0, wins: 0, coins: 0 };

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

function cloneProgress(progress: AccountProgress): AccountProgress {
  return { ...DEFAULT_PROGRESS, ...progress };
}

export class AccountStore {
  private accounts = new Map<string, StoredAccount>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as StoredAccount[];
      for (const account of parsed) {
        if (account?.id && account.authHash && account.recoveryHash) {
          account.progress = cloneProgress(account.progress);
          this.accounts.set(account.id, account);
        }
      }
    } catch (error: unknown) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
      if (code !== 'ENOENT') throw error;
    }
  }

  private publicAccount(account: StoredAccount): PublicAccount {
    const { recoveryHash: _recoveryHash, authHash: _authHash, ...publicAccount } = account;
    return { ...publicAccount, progress: cloneProgress(publicAccount.progress) };
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify([...this.accounts.values()], null, 2) + '\n';
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      await writeFile(temporary, snapshot, 'utf8');
      await rename(temporary, this.filePath);
    });
    return this.writeChain;
  }

  async create(input: { name: string; character: Character }): Promise<{ account: PublicAccount; authToken: string; recoveryCode: string }> {
    const now = new Date().toISOString();
    const id = randomBytes(12).toString('hex');
    const authToken = randomToken();
    const recoveryCode = `${randomBytes(3).toString('hex').toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`;
    const account: StoredAccount = {
      id,
      name: input.name.trim().slice(0, 24) || 'Jogador',
      character: input.character,
      progress: { ...DEFAULT_PROGRESS },
      createdAt: now,
      updatedAt: now,
      recoveryHash: hash(recoveryCode),
      authHash: hash(authToken),
    };
    this.accounts.set(id, account);
    await this.persist();
    return { account: this.publicAccount(account), authToken, recoveryCode };
  }

  authenticate(id: string, authToken: string): StoredAccount | undefined {
    const account = this.accounts.get(id);
    return account && account.authHash === hash(authToken) ? account : undefined;
  }

  async restore(id: string, recoveryCode: string): Promise<{ account: PublicAccount; authToken: string } | undefined> {
    const account = this.accounts.get(id);
    if (!account || account.recoveryHash !== hash(recoveryCode.trim().toUpperCase())) return undefined;
    const authToken = randomToken();
    account.authHash = hash(authToken);
    account.updatedAt = new Date().toISOString();
    await this.persist();
    return { account: this.publicAccount(account), authToken };
  }

  async update(id: string, authToken: string, changes: { name?: string; progress?: Partial<AccountProgress> }): Promise<PublicAccount | undefined> {
    const account = this.authenticate(id, authToken);
    if (!account) return undefined;
    if (typeof changes.name === 'string' && changes.name.trim()) account.name = changes.name.trim().slice(0, 24);
    if (changes.progress) account.progress = cloneProgress({ ...account.progress, ...changes.progress });
    account.updatedAt = new Date().toISOString();
    await this.persist();
    return this.publicAccount(account);
  }
}
