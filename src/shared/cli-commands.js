/**
 * The Omeka-S-Cli commands of the console: which ones exist, what each one
 * does to the site and how a typed line becomes arguments. The shell uses it
 * for the suggestions and the PHP worker to decide what may run (ADR-0039).
 */

export const CLI_VERSION = "1.0.1";
export const CLI_PHAR_ASSET = `assets/cli/omeka-s-cli-${CLI_VERSION}.phar`;
export const CLI_PHAR_SHA256 =
  "d56c588c8fa968e8b017d3c0f874f0beb683d3ac50428903f1e292a1599fc198";
export const CLI_MIN_PHP_VERSION = "8.2";

const MYSQL =
  "needs a MySQL server, and the Playground does not have one. To start over, use Reset Playground in the side panel.";
const CORE =
  "changes the Omeka S installation, which is fixed here. Choose another version in the side panel.";
const ADDON_FILES =
  "changes the folders of modules or themes, and that change would be lost. Add modules and themes with a blueprint.";
const MODULE_STATE =
  "is not supported here. Use the Modules page of the admin interface.";
const FILES =
  "works with files on the server, which are discarded when a command ends here.";
const BLUEPRINT =
  "is not supported here. Use the Blueprint tab of the side panel.";
const ADMIN = "is not supported here. Use the admin interface.";

const read = (name, description) => ({ name, description, access: "read" });
const write = (name, description) => ({ name, description, access: "write" });
const blocked = (reason, name, description) => ({
  name,
  description,
  access: "blocked",
  reason,
});

export const CLI_COMMANDS = [
  read("core:status", "Get Omeka S core status"),
  read("core:version", "Get the downloaded Omeka S version"),
  read("site:list", "List all sites"),
  read("site:list-permissions", "List the user permissions of a site"),
  write("site:add", "Add a new site"),
  write("site:update", "Update site details"),
  write("site:delete", "Delete a site, with its pages"),
  write("site:set-permission", "Give a user a role on a site"),
  write("site:delete-permission", "Remove a user's permission on a site"),
  read("user:list", "List all users"),
  read("user:exists", "Check if a user exists"),
  write("user:add", "Add a new user"),
  write("user:update", "Update user details"),
  write("user:enable", "Enable (activate) a user"),
  write("user:disable", "Disable (deactivate) a user"),
  write("user:delete", "Delete a user"),
  read("item:list", "List items"),
  read("item:search", "Search items by text"),
  write("item:delete", "Delete items"),
  read("item-set:list", "List item sets"),
  read("item-set:search", "Search item sets by text"),
  write("item-set:delete", "Delete item sets"),
  read("module:list", "List downloaded modules"),
  read("module:search", "Search/list available modules"),
  read("module:status", "Get module status"),
  read("module:repositories", "List available module repositories"),
  read("theme:list", "List downloaded themes"),
  read("theme:search", "Search/list available themes"),
  read("theme:status", "Get theme status"),
  read("config:get", "Get global setting"),
  read("config:list", "List all global settings"),
  write("config:set", "Set global setting"),
  read("vocabulary:list", "List vocabularies"),
  read("vocabulary:search", "Search/list available vocabularies"),
  read("resource-template:list", "List available resource templates"),
  read("custom-vocabulary:list", "List available custom vocabularies"),
  read("media:ingesters", "List the ways media can be added"),
  write("dummy:create-items", "Create dummy items"),
  write("dummy:create-item-sets", "Create dummy item sets"),

  blocked(MYSQL, "db:clear", "Empty the Omeka S database"),
  blocked(MYSQL, "db:export", "Export the database to a SQL file"),
  blocked(MYSQL, "db:import", "Replace the database with a SQL dump"),
  blocked(CORE, "core:install", "Install Omeka S"),
  blocked(CORE, "core:download", "Download Omeka S core"),
  blocked(CORE, "core:update", "Update Omeka S core"),
  blocked(CORE, "core:migrate", "Upgrade the database if needed"),
  blocked(
    "is not possible: the Playground includes a fixed version of the CLI.",
    "self-update",
    "Update omeka-s-cli to the latest version",
  ),
  blocked(ADDON_FILES, "module:download", "Download module"),
  blocked(ADDON_FILES, "module:update", "Update module"),
  blocked(ADDON_FILES, "module:delete", "Delete module"),
  blocked(MODULE_STATE, "module:install", "Install module"),
  blocked(MODULE_STATE, "module:uninstall", "Uninstall module"),
  blocked(MODULE_STATE, "module:upgrade", "Upgrade module"),
  blocked(MODULE_STATE, "module:enable", "Enable module"),
  blocked(MODULE_STATE, "module:disable", "Disable module"),
  blocked(ADDON_FILES, "theme:download", "Download theme"),
  blocked(ADDON_FILES, "theme:update", "Update theme"),
  blocked(ADDON_FILES, "theme:delete", "Delete theme"),
  blocked(FILES, "config:create-db-ini", "Create the database.ini file"),
  blocked(FILES, "config:export", "Export settings to files"),
  blocked(FILES, "config:import", "Import settings from files"),
  blocked(ADMIN, "config:modules", "Export list of modules"),
  blocked(ADMIN, "config:themes", "Export list of themes"),
  blocked(FILES, "item:export", "Export items as JSON-LD"),
  blocked(FILES, "item:import", "Import one item from JSON-LD"),
  blocked(FILES, "item-set:export", "Export item sets as JSON-LD"),
  blocked(FILES, "item-set:import", "Import one item set from JSON-LD"),
  blocked(FILES, "media:add", "Add a media to an item"),
  blocked(FILES, "resource-template:export", "Export a resource template"),
  blocked(FILES, "resource-template:import", "Import a resource template"),
  blocked(ADMIN, "resource-template:delete", "Delete a resource template"),
  blocked(FILES, "custom-vocabulary:export", "Export a custom vocabulary"),
  blocked(FILES, "custom-vocabulary:import", "Import a custom vocabulary"),
  blocked(ADMIN, "custom-vocabulary:delete", "Delete a custom vocabulary"),
  blocked(
    FILES,
    "vocabulary:create-import-config",
    "Create a config file for the import command",
  ),
  blocked(FILES, "vocabulary:import", "Import a vocabulary"),
  blocked(
    ADMIN,
    "vocabulary:import-from-repo",
    "Import a vocabulary from a repository",
  ),
  blocked(ADMIN, "vocabulary:delete", "Delete a vocabulary"),
  blocked(ADMIN, "user:update-password", "Update the password of a user"),
  blocked(ADMIN, "user:create-api-key", "Create an API key for a user"),
  blocked(ADMIN, "user:delete-api-key", "Delete an API key for a user"),
  blocked(ADMIN, "user:list-api-keys", "List API keys for a user"),
  blocked(BLUEPRINT, "blueprint:deploy", "Deploy a site from a blueprint"),
  blocked(BLUEPRINT, "blueprint:bundle", "Bundle all that a blueprint needs"),
  blocked(BLUEPRINT, "blueprint:download", "Download a blueprint's files"),
  blocked(BLUEPRINT, "blueprint:export", "Export the site as a blueprint"),
  blocked(BLUEPRINT, "blueprint:validate", "Validate a blueprint"),
];

/** Whether the CLI starts on this PHP version ("8.3"). */
export function isCliPhpVersionSupported(phpVersion) {
  const [major, minor] = String(phpVersion).split(".").map(Number);
  const [minMajor, minMinor] = CLI_MIN_PHP_VERSION.split(".").map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

/**
 * Turn a typed line into a command to run or an answer that needs no PHP:
 * `{ access, args }` or `{ result: { stdout | stderr, exitCode, blocked } }`.
 * `exitCode` is null when there is nothing that could have given one.
 */
export function resolveCliCommand(line) {
  let args;
  try {
    args = parseCommandLine(line);
  } catch (error) {
    return { result: { stderr: error.message, exitCode: null } };
  }
  if (args[0] === "omeka-s-cli") {
    args.shift();
  }

  const name = args[0] ?? "help";
  if (["help", "--help", "-h"].includes(name)) {
    return { result: { stdout: buildHelp(), exitCode: 0 } };
  }

  const command = CLI_COMMANDS.find((entry) => entry.name === name);
  if (!command) {
    return {
      result: {
        stderr: `Command ${name} not found. Type help to see all of them.`,
        exitCode: 127,
      },
    };
  }
  if (command.access === "blocked") {
    return {
      result: {
        stderr: `${name} ${command.reason}`,
        exitCode: null,
        blocked: true,
      },
    };
  }

  const refused = args.find(isRefusedArgument);
  if (refused !== undefined) {
    return {
      result: {
        stderr: `The argument ${refused} is not allowed here.`,
        exitCode: null,
      },
    };
  }
  return { access: command.access, args };
}

/**
 * Split a line at its spaces, with single quotes, double quotes and backslash
 * as in a shell. There is no shell: |, ;, > and $() are plain text.
 */
export function parseCommandLine(line) {
  const text = String(line);
  // PHP receives C strings: a NUL would cut an argument after it was checked.
  if (text.includes("\0")) {
    throw new Error("The command contains a character that is not allowed.");
  }

  const args = [];
  let current = null;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (
        char === "\\" &&
        quote === '"' &&
        (next === '"' || next === "\\")
      ) {
        current += next;
        i += 1;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= "";
    } else if (/\s/u.test(char)) {
      if (current !== null) {
        args.push(current);
        current = null;
      }
    } else if (char === "\\" && next !== undefined) {
      current = (current ?? "") + next;
      i += 1;
    } else {
      current = (current ?? "") + char;
    }
  }
  if (quote) {
    throw new Error(`The command has a ${quote} that is not closed.`);
  }
  if (current !== null) {
    args.push(current);
  }
  return args;
}

// The worker sets the base path. The CLI also splits "-qb" into "-q -b", and
// a bare "--" would turn the options that the worker adds into arguments.
function isRefusedArgument(arg) {
  return arg === "--" || /^(?:--base-path(?:=|$)|-\w*b)/u.test(arg);
}

function buildHelp() {
  const list = (access) => {
    const commands = CLI_COMMANDS.filter((entry) => entry.access === access);
    return commands
      .map((entry) => `  ${entry.name.padEnd(34)}${entry.description}`)
      .join("\n");
  };
  return [
    `Commands that read the site:\n${list("read")}`,
    `Commands that change the site:\n${list("write")}`,
    `Not available here:\n${list("blocked")}`,
    "Add --help to a command to see its arguments.",
  ].join("\n\n");
}
