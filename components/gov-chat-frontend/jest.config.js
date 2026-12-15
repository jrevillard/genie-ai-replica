module.exports = {
  testEnvironment: 'jsdom',
  roots: ['<rootDir>/src'],
  testMatch: ['<rootDir>/src/__tests__/**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/'],
  transform: {
    '^.+\\.js$': 'babel-jest',
    '^.+\\.vue$': '@vue/vue3-jest'
  },
  transformIgnorePatterns: ['/node_modules/(?!oidc-client-ts|vue-i18n|@intlify/)'],
  moduleNameMapper: {
    '^\.\./\.\./i18n$': '<rootDir>/src/__tests__/mocks/i18n.js',
    // The bus has two public paths: the src/eventBus.js shim the components
    // import and the src/core/eventBus.js module the services import. In a
    // spec, '@/eventBus' names the CORE module — the very object the shim
    // re-exports — so a mock of the bus also reaches the service that emits
    // on it. The shim must therefore stay a pure re-export: the day it
    // wrapped the bus, the two resolvers would diverge in silence.
    '^@/eventBus$': '<rootDir>/src/core/eventBus.js',
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@vue/test-utils$': '<rootDir>/node_modules/@vue/test-utils/dist/vue-test-utils.cjs.js'
  },
  setupFiles: ['<rootDir>/src/__tests__/setup.js'],
  collectCoverageFrom: [
    'src/adapters/**/*.js',
    'src/components/**/*.vue',
    'src/core/**/*.js',
    'src/ports/**/*.js',
    'src/services/**/*.js',
    'src/store/**/*.js',
    'src/utils/**/*.js',
    '!**/node_modules/**',
    '!**/__tests__/**'
  ],
  coverageThreshold: {
    global: {
      statements: 65,
      branches: 30,
      functions: 30,
      lines: 65
    }
  },
  reporters: [
    'default',
    [
      'jest-junit',
      {
        outputDirectory: 'reports',
        outputName: 'jest-frontend.xml',
        classNameTemplate: '{classname}',
        titleTemplate: '{title}',
        ancestorSeparator: ' › ',
        usePathForSuiteName: true
      }
    ]
  ]
};
