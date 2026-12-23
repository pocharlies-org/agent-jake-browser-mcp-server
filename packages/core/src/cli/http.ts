import { createHttpServer } from '../http/server.js';
import { tokensCommand } from './tokens.js';

async function serve() {
  const server = createHttpServer();
  server.listen().catch(async (error) => {
    console.error('HTTP server startup failed', error);
    await server.close();
    process.exitCode = 1;
  });
}

if (process.argv[2] === 'tokens') void tokensCommand(process.argv.slice(3));
else void serve();
