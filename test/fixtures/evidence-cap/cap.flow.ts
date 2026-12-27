// The fixture web flow on a port of its own: run.test.mjs runs that flow too, maybe at the same moment.
import web from '../flows/web.flow.ts';

export default { ...web, name: 'Fixture: evidence cap', app: { start: 'node test/fixtures/serve.mjs 5299 test/fixtures/site', url: 'http://127.0.0.1:5299/' } };
