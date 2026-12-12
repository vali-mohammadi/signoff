# signoff

```json
{
  "mcpServers": {
    "signoff": {
      "command": "node",
      "args": ["/absolute/path/to/signoff/dist/cli.js", "serve"],
      "env": {
        "SIGNOFF_DB": "/absolute/path/to/signoff/signoff.db",
        "SIGNOFF_CONFIG": "/absolute/path/to/signoff/signoff.config.json",
        "SIGNOFF_TOKEN": "paste the token of one identity from signoff.config.json"
      }
    }
  }
}
```
