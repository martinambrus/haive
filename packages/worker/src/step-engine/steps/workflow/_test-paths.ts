/** Existing 08b runner-file classifier. Evidence also includes harnesses, configs and fixtures. */
export const TEST_FILE_RE =
  /(\.(spec|test)\.[cm]?[jt]sx?|Test\.php|\.test\.php|(^|\/)test_[^/]+\.py|_test\.py)$/;

export const isLegacyTestEvidencePath = (path: string): boolean =>
  TEST_FILE_RE.test(path) ||
  /(_test\.go|_spec\.rb|Test\.(java|kt)|Tests\.cs)$/.test(path) ||
  /(^|\/)(scripts|\.github\/workflows)(\/|$)/i.test(path) ||
  /(^|\/)(setupTests|test[-_]setup|test[-_]harness|Jenkinsfile|\.gitlab-ci)(\.|$)/i.test(path) ||
  /(^|\/)(__tests__|__fixtures__|__snapshots__|tests?|spec|testing|fixtures?|harness|e2e|cypress|playwright)(\/|$)/i.test(
    path,
  ) ||
  /(^|\/)((jest|vitest|playwright|cypress|karma|mocha|ava)\.config\.[cm]?[jt]s|phpunit\.xml(\.dist)?|pytest\.ini|tox\.ini|conftest\.py)$/i.test(
    path,
  ) ||
  /(^|\/)(package\.json|composer\.json|pyproject\.toml|setup\.cfg|\.nycrc.*|\.mocharc.*|testng\.xml|pom\.xml|build\.gradle.*|Makefile|justfile)$/i.test(
    path,
  );

/** Source tests, separately from P6's broader harness/config evidence. */
export const isTestSourcePath = (path: string): boolean =>
  TEST_FILE_RE.test(path) ||
  /(_test\.go|_spec\.rb|Test\.(java|kt)|Tests\.cs|\.cy\.[cm]?[jt]sx?)$/.test(path) ||
  (/(^|\/)(__tests__|tests?|spec|e2e|cypress)(\/|$)/i.test(path) &&
    /\.(?:[cm]?[jt]sx?|php|py|rb|go|java|kt|cs)$/.test(path));

export const isCheckDefinitionPath = (path: string): boolean =>
  /(^|\/)(AGENTS\.md|CLAUDE\.md|Jenkinsfile|\.gitlab-ci\.yml|azure-pipelines\.ya?ml)$/.test(path) ||
  /(^|\/)(?:\.github\/workflows|\.circleci)\//.test(path) ||
  /(^|\/)(?:\.travis\.yml|bitbucket-pipelines\.yml|codecov\.yml|ruff\.toml|\.flake8|mypy\.ini|\.golangci\.yml|\.rubocop\.yml|tsconfig[^/]*\.json)$/.test(
    path,
  ) ||
  /(^|\/)\.(?:claude|agents|codex|gemini|opencode)\/(?:agents|skills)\//.test(path) ||
  /(^|\/)(?:(?:jest|vitest|playwright|cypress|karma|mocha|ava|eslint|stylelint|nyc|coverage)\.config\.[^/]+|\.(?:eslintrc|stylelintrc|nycrc|coveragerc|mocharc)[^/]*|phpunit\.xml(?:\.dist)?|phpcs\.xml(?:\.dist)?|phpstan\.neon(?:\.dist)?|pytest\.ini|tox\.ini|conftest\.py|pyproject\.toml|setup\.cfg|testng\.xml|pom\.xml|build\.gradle[^/]*)$/i.test(
    path,
  );

/** P1 capture/scan includes check definitions; P6 keeps its original evidence classifier. */
export const isTestEvidencePath = (path: string): boolean =>
  isLegacyTestEvidencePath(path) ||
  isTestSourcePath(path) ||
  isCheckDefinitionPath(path) ||
  /(^|\/)(?:jest|vitest)\.setup\.[^/]+$/.test(path) ||
  /(^|\/)vite\.config\.[^/]+$/i.test(path);
