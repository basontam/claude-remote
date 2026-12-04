/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/renderer/**/*.{html,tsx,ts}'],
  theme: {
    extend: {
      colors: {
        'term-bg': 'var(--bg-primary)',
        'term-fg': 'var(--text-primary)',
        'sidebar-bg': 'var(--bg-tertiary)',
        'sidebar-hover': 'var(--bg-hover)',
        'sidebar-active': 'var(--bg-secondary)',
        'accent': 'var(--accent)',
        'accent-dim': 'var(--accent-green)',
        'accent-green': 'var(--accent-green)',
        'notify-ring': 'var(--accent)',
        'surface': 'var(--bg-secondary)',
        'surface-hover': 'var(--bg-hover)',
        'border-subtle': 'var(--border-subtle)',
        'text-primary': 'var(--text-primary)',
        'text-secondary': 'var(--text-secondary)',
        'text-muted': 'var(--text-muted)',
        'text-placeholder': 'var(--text-placeholder)',
      },
      borderColor: {
        DEFAULT: 'var(--border)',
      }
    }
  },
  plugins: []
}
