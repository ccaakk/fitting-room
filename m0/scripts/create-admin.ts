import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { createUserWithPassword, generateTempPassword } from '../src/users.ts';

/** 创建管理员账号：生成一次性随机初始密码并只打印这一次，首次登录强制改密。 */
async function main(): Promise<void> {
  const username = process.argv[2];
  if (!username) {
    console.error('用法：npm run create-admin -- <用户名>');
    process.exitCode = 1;
    return;
  }
  const dataDir = resolve(process.env.DATA_DIR?.trim() || join(ROOT, 'data'));
  const db = openDb(join(dataDir, 'fr.sqlite'));
  try {
    const tempPassword = generateTempPassword();
    const user = await createUserWithPassword(db, {
      username,
      password: tempPassword,
      isAdmin: true,
      mustChangePassword: true,
    });
    console.log(`已创建管理员账号：${user.username}（id=${user.id}）`);
    console.log(`一次性初始密码：${tempPassword}`);
    console.log('这个密码只显示这一次；首次登录后会要求修改密码。');
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error: unknown) => {
    console.error(`创建失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
