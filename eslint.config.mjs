import tseslint from 'typescript-eslint';
export default tseslint.config(...tseslint.configs.recommended,{ignores:['**/node_modules/**','**/.next/**','**/dist/**','**/coverage/**','**/generated/**']},{files:['**/*.{ts,tsx,mts,cts}'],rules:{'@typescript-eslint/consistent-type-imports':'error'}});
