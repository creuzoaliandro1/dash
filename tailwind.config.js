export default {
  content: [
    './index.html',
    './src/**/*.{js,jsx,ts,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        'dark-bg': '#000000',
        'dark-surface': '#2f2f2f',
        'dark-surface-2': '#353535',
        'dark-surface-3': '#3c3c3c',
        'dark-border': '#4c4c4c',
        'dark-border-strong': '#555555',
      },
      fontFamily: {
        'inter': ["'Inter', -apple-system, BlinkMacSystemFont, sans-serif"],
        'mono': ["'JetBrains Mono', monospace"],
      },
    },
  },
  plugins: [],
}
