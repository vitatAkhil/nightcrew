import { accessSync, readFileSync, readdirSync, statSync, existsSync } from 'fs';
import { join, resolve, basename, sep } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export function findSecrets(text: string): string[] {
  const found = [];
  
  // SonarQube token pattern
  if (/(squ_[A-Za-z0-9]{30,})/.test(text)) {
    found.push("SonarQube token");
  }
  
  // GitHub token patterns
  if (/(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/.test(text) || /github_pat_[A-Za-z0-9_]{30,}/.test(text)) {
    found.push("GitHub token");
  }
  
  // Authorization header pattern
  if (/authorization\s*[:=]\s*["']?(bearer|token|basic)\s+\S+/i.test(text)) {
    found.push("Authorization header");
  }
  
  // Private key pattern
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
    found.push("private key");
  }
  
  return found;
}

export function findEmails(text: string): string[] {
  const emailRegex = /[\w.%+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/g;
  const matches = text.match(emailRegex) || [];
  
  return Array.from(new Set(matches.filter(email => 
    !email.endsWith("@users.noreply.github.com") && 
    !email.endsWith("@example.com")
  )));
}

export function checkNight(runsDir: string, night: string): { files: string[]; secrets: { file: string; kinds: string[] }[]; emails: { file: string; emails: string[] }[] } {
  // Validate night name to prevent path traversal
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(night) || night.includes('..')) {
    throw new Error('bad night name: ' + night);
  }
  
  const base = resolve(runsDir);
  const nightDir = resolve(base, basename(night));
  if (!nightDir.startsWith(base + sep)) {
    throw new Error('bad night name: ' + night);
  }
  
  // Check if night folder exists
  try {
    accessSync(nightDir, 0); // F_OK
  } catch (e) {
    throw new Error(`no such night: ${night}`);
  }
  
  const files: string[] = [];
  const secrets: { file: string; kinds: string[] }[] = [];
  const emails: { file: string; emails: string[] }[] = [];
  
  // Add the main log file
  const logFile = join(runsDir, 'night-shift.log');
  if (existsSync(logFile)) {
    files.push('night-shift.log');
  }
  
  // Function to recursively get all files in a directory
  function getAllFiles(dir: string) {
    try {
      const items = readdirSync(dir);
      for (const item of items) {
        const itemPath = join(dir, item);
        const stat = statSync(itemPath);
        
        // Skip temp directories
        if (item === 'tmp' && stat.isDirectory()) {
          continue;
        }
        
        if (stat.isDirectory()) {
          getAllFiles(itemPath);
        } else {
          files.push(itemPath.replace(`${runsDir}/`, ''));
        }
      }
    } catch (e) {
      // Silently ignore errors in file traversal
    }
  }
  
  // Get all files from the night directory
  getAllFiles(nightDir);
  
  // Read each file and check for secrets/emails
  for (const file of files) {
    const filePath = join(runsDir, file);
    if (existsSync(filePath)) {
      try {
        const content = readFileSync(filePath, 'utf-8');
        
        // Check for secrets
        const foundSecrets = findSecrets(content);
        if (foundSecrets.length > 0) {
          secrets.push({ file, kinds: foundSecrets });
        }
        
        // Check for emails
        const foundEmails = findEmails(content);
        if (foundEmails.length > 0) {
          emails.push({ file, emails: foundEmails });
        }
      } catch (e) {
        // Fail closed: treat unreadable files as secrets
        secrets.push({ file, kinds: ['could not read file'] });
      }
    }
  }
  
  return { files, secrets, emails };
}

// CLI execution - ES module compatible version
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runsDir = process.env.NIGHTTRACE_RUNS_DIR || "runs";
  const night = process.argv[2];
  
  if (!night) {
    console.error("Usage: node dist/publish.js <night>");
    process.exit(1);
  }
  
  try {
    const { files, secrets, emails } = checkNight(runsDir, night);
    
    // Check for secrets
    if (secrets.length > 0) {
      for (const secret of secrets) {
        console.error(`REFUSED: ${secret.file}: ${secret.kinds.join(', ')}`);
      }
      process.exit(1);
    }
    
    // Check for emails
    if (emails.length > 0) {
      for (const email of emails) {
        console.warn(`WARNING: ${email.file} contains an email address (${email.emails.length})`);
      }
    }
    
    // If no secrets found, print OK message and add files to git
    console.log(`OK: ${files.length} files checked, no secrets`);
    console.log(`git add runs/night-shift.log runs/${night}`);
  } catch (error) {
    if ((error as any).message && (error as any).message.startsWith("no such night:")) {
      console.error((error as any).message);
      process.exit(1);
    }
    throw error;
  }
}