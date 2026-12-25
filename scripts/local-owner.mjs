// Isolated local walkthrough only. This entry never runs from the web server.
// Keep private state outside the checkout and do not load a deployment .env.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const self=fileURLToPath(import.meta.url);
const root=fileURLToPath(new URL('../',import.meta.url));
const secret=()=>randomBytes(32).toString('hex');
const configPath=dir=>join(dir,'owner-review.json');
const problem=message=>Object.assign(new Error(message),{safe:true});

export async function prepareOwner(dir) {
  const file=configPath(dir);
  const data={
    database:'mysql://review:REPLACE_DB_PASSWORD@127.0.0.1:3307/rankhub_owner_review',
    email:'owner-'+secret().slice(0,12)+'@example.test',password:secret().slice(0,32),session:secret(),encryption:secret(),
  };
  await writeFile(file,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});
  return file;
}

export function localSettings(data,dir) {
  let db;
  try { db=new URL(data.database); } catch {}
  if (db?.protocol!=='mysql:' || db.hostname!=='127.0.0.1' || !db.username || !db.password ||
      db.pathname!=='/rankhub_owner_review' || db.search || db.hash || db.password==='REPLACE_DB_PASSWORD') {
    throw problem('Choose the dedicated local database on 127.0.0.1 and set its password.');
  }
  if (!/^owner-[0-9a-f]{12}@example\.test$/.test(data.email) || !/^[0-9a-f]{32}$/.test(data.password) ||
      ![data.session,data.encryption].every(k=>/^[0-9a-f]{64}$/.test(k))) {
    throw problem('Keep the generated owner identity and signing keys unchanged.');
  }
  return {
    NODE_ENV:'development',APP_URL:'http://127.0.0.1:3047',HOST:'127.0.0.1',PORT:'3047',
    DATABASE_URL:data.database,SESSION_SECRET:data.session,CONNECTOR_ENCRYPTION_KEY:Buffer.from(data.encryption,'hex').toString('base64'),
    FILE_STORAGE_DIR:join(dir,'files'),JOBS_KEY:secret(),SIGNUP_ENABLED:'0',RUN_BACKGROUND_JOBS:'0',
    ROS_FULL_SUITE:'1',UI_APP_LIBRARY:'1',CONTRACTOR_ONBOARDING:'1',FIELD_ESTIMATE_BRAND:'1',
    CRM_I18N_PAGE_BODIES:'1',ONE_WAVE_CLOSURE:'1',
  };
}

export async function checkOwnerDatabase(query,email) {
  const tables=await query('SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() LIMIT 1');
  if (!tables.length) return 'create';
  const owners=await query("SELECT email FROM users WHERE role='owner' LIMIT 2").catch(()=>[]);
  if (owners.length!==1 || owners[0].email!==email) throw problem('Database belongs to a different setup or is incomplete. No changes made.');
  return 'resume';
}

async function main() {
  const [arg,path]=process.argv.slice(2);
  const init=arg==='--init';
  if (!arg || (init && !path)) throw problem('Provide a private directory outside the checkout. Use --init on the first run.');
  if (process.env.NODE_ENV==='production') throw problem('Local reviews cannot run in production.');
  const location=resolve(init?path:arg);
  if (init) await mkdir(location,{mode:0o700,recursive:true});
  const dir=await realpath(location);
  if ((dir+sep).startsWith(root)) throw problem('Choose a private directory outside this checkout.');
  if (init) {
    await prepareOwner(dir);
    console.log('Created owner-review.json. Set its local database URL. Keep the file private.');
    return;
  }
  if (existsSync(join(root,'.env'))) throw problem('Use a clean checkout without a .env file.');
  const file=configPath(dir);
  const info=await lstat(file);
  if (!info.isFile() || (process.platform!=='win32' && (info.mode&0o077))) throw problem('Make owner-review.json readable only by its owner.');
  const data=JSON.parse(await readFile(file,'utf8'));
  const settings=localSettings(data,dir);
  // Import config only after discarding inherited provider and owner values.
  for (const key of Object.keys(process.env)) if (!['PATH','SystemRoot','TMPDIR','TEMP','TMP','LANG'].includes(key)) delete process.env[key];
  Object.assign(process.env,settings);
  const { q,migrate,withAdvisoryLock,closePool }=await import('../src/db.js');
  let app;
  try {
    const lock=await withAdvisoryLock('owner-review',async()=>{
      const state=await checkOwnerDatabase(q,data.email);
      await migrate();
      if (state==='create') {
        const { createWorkspaceWithOwner }=await import('../src/auth.js');
        await createWorkspaceWithOwner({workspaceName:'My business',email:data.email,password:data.password,plan:'internal'});
      }
    });
    if (!lock.acquired) throw problem('Another local setup is in progress.');
    const { buildApp }=await import('../src/app.js');
    app=await buildApp({logger:false});
    await app.listen({port:Number(settings.PORT),host:settings.HOST});
    console.log('Private local review ready. Sign in at '+settings.APP_URL+'/login?next=/onboarding using owner-review.json.');
    const stop=async()=>{ await app.close(); await closePool(); };
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
  } catch (error) {
    await app?.close();
    await closePool();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1])===self) {
  main().catch(error=>{
    // Errors from drivers and configuration parsers can include credentials.
    console.error(error.safe?error.message:'Could not open the local review. Check the private file, local database, migrations and port. '+(error.code||''));
    process.exitCode=1;
  });
}
