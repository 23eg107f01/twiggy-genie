import { createCommerceApp } from './app.js';
const port=Number(process.env['COMMERCE_API_PORT']??4000);
createCommerceApp().listen(port,()=>process.stdout.write(`Commerce API listening on ${port}\n`));
