import { loadProfile } from './profile.mjs';

try {
  console.log(JSON.stringify(loadProfile().followerSession));
} catch (error) {
  console.error(`steward-follower-session: ${error.message}`);
  process.exitCode = 2;
}
