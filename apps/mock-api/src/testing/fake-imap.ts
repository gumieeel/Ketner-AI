/**
 * Поддельный IMAP-сервер для тестов чтения почты: ровно те команды, которые шлёт `ImapMailbox`.
 * Пишет журнал команд — тест видит, что ящик открыт только для чтения.
 */

import { createServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

export interface FakeLetter {
  uid: number;
  source: string;
  at: Date;
}

export interface FakeImap {
  port: number;
  uidValidity: number;
  letters: FakeLetter[];
  /** Команды без метки; пароль не пишется. */
  commands: string[];
  /** Ответ на вход вместо «OK»: `NO [AUTHENTICATIONFAILED] …`. */
  loginReply: string | null;
  /** Замолчать на этой команде. */
  silentOn: string | null;
  close(): Promise<void>;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (value: number) => String(value).padStart(2, '0');
const internalDate = (at: Date) =>
  `${pad(at.getUTCDate())}-${MONTHS[at.getUTCMonth()]}-${at.getUTCFullYear()} ` +
  `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())} +0000`;

export async function createFakeImap(login: { user: string; pass: string }): Promise<FakeImap> {
  const sockets = new Set<Socket>();
  const state: Omit<FakeImap, 'port' | 'close'> = {
    uidValidity: 1,
    letters: [],
    commands: [],
    loginReply: null,
    silentOn: null,
  };

  const answer = (socket: Socket, line: string) => {
    const [tag = '', ...rest] = line.split(' ');
    const command = rest.join(' ');
    const name = (rest[0]?.toUpperCase() === 'UID' ? rest[1] : rest[0])?.toUpperCase() ?? '';
    state.commands.push(name === 'LOGIN' ? 'LOGIN' : command);
    if (name === state.silentOn) return;
    const send = (value: string) => socket.write(`${value}\r\n`);
    const ok = (text = 'done') => send(`${tag} OK ${text}`);
    if (name === 'CAPABILITY') {
      send('* CAPABILITY IMAP4rev1');
      return ok();
    }
    if (name === 'LOGIN') {
      const good = command.includes(login.user) && command.includes(login.pass);
      if (state.loginReply) return send(`${tag} ${state.loginReply}`);
      return good ? ok() : send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
    }
    if (name === 'LIST' || name === 'LSUB') {
      send(`* ${name} (\\HasNoChildren) "/" INBOX`);
      return ok();
    }
    if (name === 'SELECT' || name === 'EXAMINE') {
      send('* FLAGS (\\Seen)');
      send(`* ${state.letters.length} EXISTS`);
      send(`* OK [UIDVALIDITY ${state.uidValidity}] ok`);
      send(`* OK [UIDNEXT ${(state.letters.at(-1)?.uid ?? 0) + 1}] ok`);
      return ok(name === 'EXAMINE' ? '[READ-ONLY] done' : '[READ-WRITE] done');
    }
    if (name === 'SEARCH') {
      const from = /UID (\d+):\*/iu.exec(command)?.[1];
      const since = /SINCE "?(\d{1,2}-\w{3}-\d{4})"?/iu.exec(command)?.[1];
      const last = state.letters.at(-1)?.uid;
      const uids = state.letters
        .filter((letter) =>
          // Как настоящий сервер: «N:*» включает последнее письмо всегда.
          from ? letter.uid >= Number(from) || letter.uid === last : letter.at >= new Date(since!),
        )
        .map((letter) => letter.uid);
      send(`* SEARCH${uids.map((uid) => ` ${uid}`).join('')}`);
      return ok();
    }
    if (name === 'FETCH') {
      const wanted = new Set<number>();
      for (const part of rest[2]!.split(',')) {
        const [a, b = a] = part.split(':').map(Number);
        for (let uid = a!; uid <= b!; uid += 1) wanted.add(uid);
      }
      const max = Number(/BODY\.PEEK\[\]<\d+\.(\d+)>/iu.exec(command)?.[1] ?? Infinity);
      state.letters.forEach((letter, index) => {
        if (!wanted.has(letter.uid)) return;
        const source = Buffer.from(letter.source).subarray(0, max);
        socket.write(
          `* ${index + 1} FETCH (UID ${letter.uid} INTERNALDATE "${internalDate(letter.at)}" ` +
            `BODY[]<0> {${source.length}}\r\n`,
        );
        socket.write(source);
        send(')');
      });
      return ok();
    }
    if (name === 'LOGOUT') {
      send('* BYE bye');
      ok();
      return socket.end();
    }
    return ok();
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('* OK ready\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line) answer(socket, line);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return Object.assign(state, {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}
