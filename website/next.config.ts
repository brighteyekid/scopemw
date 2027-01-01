import path from 'node:path';
import type { NextConfig } from 'next';

const config: NextConfig = {
  output: 'export',
  outputFileTracingRoot: path.join(import.meta.dirname, '..'),
  // The home page demo runs the library's own source in the browser. Its imports end in `.js`,
  // which Turbopack does not map to `.ts`, so the scripts use webpack.
  webpack(webpackConfig, { webpack }) {
    webpackConfig.resolve.extensionAlias = { '.js': ['.ts', '.js'] };
    webpackConfig.plugins.push(
      new webpack.NormalModuleReplacementPlugin(
        /^node:async_hooks$/,
        path.join(import.meta.dirname, 'lib/async-hooks-browser.ts')
      )
    );
    return webpackConfig;
  },
};

export default config;
