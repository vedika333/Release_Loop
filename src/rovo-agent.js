
import api from '@forge/api';

export function messageLogger(payload) {
  console.log(`Logging message: ${payload.message}`);
}

export async function graphEcho() {
  try {
 const response = await api.asUser().requestTeamworkGraph(`
  query release_echo {
    echo(myString: "Hello World!")
  }
`);

    const result = await response.json();

    console.log('Teamwork Graph Echo result:', JSON.stringify(result));

    return result;
  } catch (error) {
    console.error('Teamwork Graph Echo failed:', error);
    return {
      success: false,
      error: error.message
    };
  }
}
