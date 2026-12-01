import { buildApp } from './app.js';

const app = buildApp();
app.listen({ host: '0.0.0.0', port: Number(process.env.PORT || 3000) }).catch((e) => {
  app.log.error(e);
  process.exit(1);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.close().then(() => process.exit(0)));
