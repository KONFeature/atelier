import { describe, expect, test } from "bun:test";
import { loadConfig, schemaDefaults, validateConfig } from "./config.loader.ts";
import type { AtelierConfig } from "./config.schema.ts";

/** A production config that passes every production check. */
function productionConfig(): AtelierConfig {
  const config = schemaDefaults();
  config.server.mode = "production";
  config.auth.github.clientId = "id";
  config.auth.github.clientSecret = "secret";
  config.auth.jwtSecret = "a-real-jwt-secret";
  config.auth.defaultOrg = "team";
  config.domain.baseDomain = "atelier.example.com";
  return config;
}

const fields = (config: AtelierConfig) =>
  validateConfig(config).map((e) => e.field);

describe("validateConfig", () => {
  test("a complete production config has no errors", () => {
    expect(validateConfig(productionConfig())).toEqual([]);
  });

  test("production requires auth.defaultOrg (its owners are the admins)", () => {
    const config = productionConfig();
    config.auth.defaultOrg = undefined;
    expect(fields(config)).toContain("auth.defaultOrg");
  });

  test("local mode runs without a default org", () => {
    const config = schemaDefaults();
    config.server.mode = "local";
    expect(fields(config)).not.toContain("auth.defaultOrg");
  });

  test("an unknown server mode is a schema error", () => {
    const config = schemaDefaults();
    (config.server as { mode: string }).mode = "mock";
    expect(fields(config)).toContain("/server/mode");
  });

  // The console writes it unquoted into shell snippets and ~/.ssh paths.
  test("an SSH alias that isn't a plain Host word is a schema error", () => {
    const config = productionConfig();
    config.domain.ssh.alias = "atelier-work";
    expect(fields(config)).toEqual([]);
    config.domain.ssh.alias = "atelier; rm -rf ~";
    expect(fields(config)).toContain("/domain/ssh/alias");
  });
});

describe("coordinator", () => {
  const env = {
    ATELIER_COORDINATOR_BASE_URL: "https://llm.example.com",
    ATELIER_COORDINATOR_API: "anthropic-messages",
    ATELIER_COORDINATOR_MODEL: "some-model",
    ATELIER_COORDINATOR_API_KEY: "the-secret-key",
  };
  const load = (vars: Record<string, string>) => {
    Object.assign(process.env, vars);
    try {
      return loadConfig({ skipFile: true }).coordinator;
    } finally {
      for (const key of Object.keys(vars)) delete process.env[key];
    }
  };

  test("unset means none, complete is read", () => {
    expect(load({})).toBeUndefined();
    expect(load(env)).toEqual({
      baseUrl: "https://llm.example.com",
      api: "anthropic-messages",
      model: "some-model",
      apiKey: "the-secret-key",
    });
  });

  test("a partial or invalid setting throws, without quoting the key", () => {
    const { ATELIER_COORDINATOR_MODEL: _, ...partial } = env;
    expect(() => load(partial)).toThrow("ATELIER_COORDINATOR_MODEL");
    expect(() =>
      load({ ...env, ATELIER_COORDINATOR_PRICE_INPUT: "2" }),
    ).toThrow("ATELIER_COORDINATOR_PRICE_OUTPUT");
    expect(() => load({ ...env, ATELIER_COORDINATOR_API: "grpc" })).toThrow(
      /^Invalid coordinator setting: ATELIER_COORDINATOR_API$/,
    );
  });
});

describe("kubernetes security keys", () => {
  test("defaults: toolsets follow registryUrl, the stock egress policy", () => {
    const { kubernetes } = schemaDefaults();
    expect(kubernetes.toolsetRegistryUrl).toBe("");
    expect(kubernetes.internetEgressPolicy).toBe("sandbox-egress-internet");
  });

  test("read from their env vars", () => {
    const env = {
      ATELIER_K8S_TOOLSET_REGISTRY_URL: "toolsets.example.svc:5000",
      ATELIER_K8S_INTERNET_EGRESS_POLICY: "egress-public",
    };
    Object.assign(process.env, env);
    try {
      const { kubernetes } = loadConfig({ skipFile: true });
      expect(kubernetes.toolsetRegistryUrl).toBe("toolsets.example.svc:5000");
      expect(kubernetes.internetEgressPolicy).toBe("egress-public");
    } finally {
      for (const key of Object.keys(env)) delete process.env[key];
    }
  });

  // It goes into a Kubernetes API path unencoded.
  test("an egress policy name that isn't a DNS-1123 subdomain is a schema error", () => {
    const config = productionConfig();
    config.kubernetes.internetEgressPolicy = "egress.public-1";
    expect(fields(config)).toEqual([]);
    for (const name of ["../x", "Egress", "a".repeat(254)]) {
      config.kubernetes.internetEgressPolicy = name;
      expect(fields(config)).toContain("/kubernetes/internetEgressPolicy");
    }
  });
});

describe("validateConfig: serviceAccounts", () => {
  const KEY = `atl_${"a".repeat(40)}`;

  function withAccounts(
    accounts: AtelierConfig["serviceAccounts"],
    mode: "production" | "local" = "production",
  ): AtelierConfig {
    const config = productionConfig();
    config.server.mode = mode;
    config.serviceAccounts = accounts;
    return config;
  }

  test("none declared is the default and valid", () => {
    expect(schemaDefaults().serviceAccounts).toEqual([]);
  });

  test("names must be valid and unique, in every mode", () => {
    const accounts = [
      { name: "Bad_Name", org: "team" },
      { name: "ok", org: "team" },
      { name: "ok", org: "team" },
    ];
    for (const mode of ["production", "local"] as const) {
      const config = withAccounts(accounts, mode);
      expect(fields(config)).toEqual([
        "serviceAccounts[0].name",
        "serviceAccounts[2].name",
      ]);
    }
  });

  test("an App needs exactly one of privateKeyEnv and privateKeyFile", () => {
    const app = { appId: "1", installationId: "2" };
    process.env.SA_TEST_PEM = "pem";
    const both = withAccounts([
      {
        name: "a",
        org: "team",
        github: { ...app, privateKeyEnv: "SA_TEST_PEM", privateKeyFile: "/x" },
      },
    ]);
    const none = withAccounts([{ name: "a", org: "team", github: app }]);
    const one = withAccounts([
      {
        name: "a",
        org: "team",
        github: { ...app, privateKeyEnv: "SA_TEST_PEM" },
      },
    ]);
    expect(fields(both)).toEqual(["serviceAccounts[0].github"]);
    expect(fields(none)).toEqual(["serviceAccounts[0].github"]);
    expect(fields(one)).toEqual([]);
  });

  test("an empty repositories list is refused in every mode", () => {
    process.env.SA_TEST_PEM = "pem";
    const accounts = [
      {
        name: "a",
        org: "team",
        github: {
          appId: "1",
          installationId: "2",
          privateKeyEnv: "SA_TEST_PEM",
          repositories: [],
        },
      },
    ];
    for (const mode of ["production", "local"] as const) {
      expect(fields(withAccounts(accounts, mode))).toEqual([
        "serviceAccounts[0].github.repositories",
      ]);
    }
  });

  test("missing secrets and malformed keys fail production, not local", () => {
    delete process.env.SA_TEST_MISSING;
    delete process.env.SA_TEST_MISSING_KEY;
    process.env.SA_TEST_BADKEY = "atl_short";
    const accounts = [
      {
        name: "a",
        org: "team",
        github: {
          tokenEnv: "SA_TEST_MISSING",
          gitName: "n",
          gitEmail: "e@x",
        },
        apiKey: { env: "SA_TEST_BADKEY" },
      },
      { name: "b", org: "team", apiKey: { env: "SA_TEST_MISSING_KEY" } },
    ];
    expect(fields(withAccounts(accounts))).toEqual([
      "serviceAccounts[0].github.tokenEnv",
      "serviceAccounts[0].apiKey.env",
      "serviceAccounts[1].apiKey.env",
    ]);
    expect(fields(withAccounts(accounts, "local"))).toEqual([]);
    process.env.SA_TEST_BADKEY = KEY;
    process.env.SA_TEST_MISSING = "ghp_x";
    process.env.SA_TEST_MISSING_KEY = KEY;
    expect(fields(withAccounts(accounts))).toEqual([]);
  });
});
