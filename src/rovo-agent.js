
import api from '@forge/api';

export function messageLogger(payload) {
  console.log(`Logging message: ${payload.message}`);
}


export async function graphEcho() {
  try {
    const query = `
      query release_getJiraWorkItem {
        jiraWorkItem(
          id: "ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/66333"
        ) {
          id
          key
          summary
          description
          status {
            name
          }
          webUrl
        }
      }
    `;

    const response = await api.asUser().requestTeamworkGraph(query);
    const result = await response.json();

    console.log('Teamwork Graph Jira issue result:', JSON.stringify(result));

    return result;
  } catch (error) {
    console.error('Teamwork Graph Jira issue lookup failed:', error);

    return {
      success: false,
      error: error.message
    };
  }
}
