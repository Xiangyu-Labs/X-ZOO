import { indexJobs, parsePayload } from '../src/define-job';
import { allJobs } from '../src/jobs.gen';
// Deliberately no queue or runtime container: verify all definitions at build time.
for (const definition of indexJobs(allJobs).values())
  if (definition.repeat) parsePayload(definition, {});
