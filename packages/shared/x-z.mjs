import { z } from 'zod';
const t = (s, v) => { const r = s.safeParse(v); console.log(JSON.stringify(r.success ? 'ok' : r.error.issues)); };
t(z.string().min(2), 'a'); t(z.string().max(2), 'abc'); t(z.number().int(), 1.5); t(z.int(), 1.5); t(z.int(), 's');
t(z.number().min(1).max(5), 9); t(z.array(z.string()).max(1), ['a','b']); t(z.enum(['a','b']), 'c'); t(z.literal('x'), 'y');
t(z.string().regex(/^[a-f]+$/), 'zz'); t(z.object({a:z.string(), b:z.number().optional()}), {b:'x'}); t(z.object({a:z.string()}), []);
t(z.object({a:z.string().optional()}), {a:null}); t(z.string().url(), 'x'); t(z.iso.date(), 'x'); t(z.number().positive(), -1); t(z.string().trim().min(1),' ');
t(z.number(), NaN); t(z.number(), null);t(z.array(z.string()), {});t(z.boolean(),'x');t(z.string().length(3),'x'); t(z.string().email(),'x'); t(z.number().nonnegative(), -1);t(z.string().datetime({offset:true}),'x');
