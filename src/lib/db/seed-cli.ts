import { seedDevelopmentDemoData } from './seed';

const res = await seedDevelopmentDemoData();
console.log(res.message);
