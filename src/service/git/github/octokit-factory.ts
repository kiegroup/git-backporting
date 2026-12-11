import { Octokit } from "@octokit/rest";

/**
 * Creates independently configured Octokit clients.
 */
export default class OctokitFactory {
  
  public static getOctokit(token: string | undefined, apiUrl: string): Octokit {
    return new Octokit({
      auth: token,
      userAgent: "kiegroup/git-backporting",
      baseUrl: apiUrl
    });
  }
}
