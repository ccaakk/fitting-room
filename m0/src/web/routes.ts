// 路由聚合出口：各领域处理器按功能拆分，route() 只负责分发。
export * from './routes/history.ts';
export * from './routes/wardrobe.ts';
export * from './routes/models.ts';
export * from './routes/looks.ts';
export * from './routes/tryon.ts';
export * from './routes/settings.ts';
export { route } from './routes/index.ts';
