import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { InfraStack } from '../lib/infra-stack';

const webDistPath = path.join(__dirname, 'fixtures', 'web-dist');

// Same setup as auth.test.ts: real cdk.json feature flags, no Lambda bundling.
const cdkJson = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'cdk.json'), 'utf8'),
) as { context: Record<string, unknown> };

const app = new cdk.App({
  context: { ...cdkJson.context, 'aws:cdk:bundling-stacks': [] },
});
const stack = new InfraStack(app, 'ApiTestStack', { webDistPath });
const template = Template.fromStack(stack);

type Resource = {
  Properties: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};

// Looked up without assertions at load time; the count test checks existence.
function all(type: string): [string, Resource][] {
  return Object.entries(template.findResources(type)) as [string, Resource][];
}
function first(type: string): [string, Resource] {
  return all(type)[0] ?? ['<missing>', { Properties: {} }];
}

const [apiId, api] = first('AWS::ApiGatewayV2::Api');
const [poolId] = first('AWS::Cognito::UserPool');
const [clientId] = first('AWS::Cognito::UserPoolClient');
const [distributionId] = first('AWS::CloudFront::Distribution');

const routes = all('AWS::ApiGatewayV2::Route');
const routeFor = (key: string) =>
  routes.find(([, r]) => r.Properties.RouteKey === key);
const tableNamed = (prefix: string): [string, Resource] =>
  all('AWS::DynamoDB::GlobalTable').find(([id]) => id.startsWith(prefix)) ?? [
    '<missing>',
    { Properties: {} },
  ];
const [tableId] = tableNamed('TradesTable');
const [symbolsTableId, symbolsTable] = tableNamed('SymbolsTable');
const [tagsTableId, tagsTable] = tableNamed('TagsTable');
const functions = all('AWS::Lambda::Function').filter(([id]) =>
  /^Api(Health|Me|CreateTrade|GetTrade|ListTrades|UpdateTrade|DeleteTrade|ListSymbols|PutSymbol|DeleteSymbol|ListTags|CreateTag|RenameTag|DeleteTag)Function[0-9A-F]{8}$/.test(
    id,
  ),
);
const functionNamed = (name: string) =>
  functions.find(([id]) => id.startsWith(`Api${name}Function`)) ?? [
    '<missing>',
    { Properties: {} },
  ];
const roleIdOf = (name: string) =>
  (functionNamed(name)[1].Properties.Role as { 'Fn::GetAtt': string[] })[
    'Fn::GetAtt'
  ][0]!;
/** Statements of every AWS::IAM::Policy attached to the function's role. */
const statementsOf = (name: string): Record<string, unknown>[] => {
  const roleId = roleIdOf(name);
  return all('AWS::IAM::Policy')
    .filter(([, p]) =>
      (p.Properties.Roles as { Ref: string }[]).some((r) => r.Ref === roleId),
    )
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
};
const tableArn = { 'Fn::GetAtt': [tableId, 'Arn'] };
const symbolsArn = { 'Fn::GetAtt': [symbolsTableId, 'Arn'] };
const tagsArn = { 'Fn::GetAtt': [tagsTableId, 'Arn'] };

test('stack has exactly one HTTP API, one stage, one authorizer and fourteen routes', () => {
  expect(all('AWS::ApiGatewayV2::Api')).toHaveLength(1);
  expect(all('AWS::ApiGatewayV2::Stage')).toHaveLength(1);
  expect(all('AWS::ApiGatewayV2::Authorizer')).toHaveLength(1);
  expect(routes.map(([, r]) => r.Properties.RouteKey).sort()).toEqual([
    'DELETE /symbols/{root}',
    'DELETE /tags/{id}',
    'DELETE /trades/{id}',
    'GET /health',
    'GET /me',
    'GET /symbols',
    'GET /tags',
    'GET /trades',
    'GET /trades/{id}',
    'PATCH /tags/{id}',
    'PATCH /trades/{id}',
    'POST /tags',
    'POST /trades',
    'PUT /symbols/{root}',
  ]);
  expect(api.Properties.ProtocolType).toBe('HTTP');
});

describe('CORS', () => {
  const cors = () => api.Properties.CorsConfiguration;

  test('origins are exactly the distribution URL and localhost', () => {
    const origins = cors().AllowOrigins as unknown[];
    expect(origins).toHaveLength(2);
    expect(origins).toEqual(
      expect.arrayContaining([
        'http://localhost:5173',
        {
          'Fn::Join': [
            '',
            ['https://', { 'Fn::GetAtt': [distributionId, 'DomainName'] }],
          ],
        },
      ]),
    );
  });

  test('methods, headers and max age', () => {
    expect([...cors().AllowMethods].sort()).toEqual([
      'DELETE',
      'GET',
      'OPTIONS',
      'PATCH',
      'POST',
      'PUT',
    ]);
    expect([...cors().AllowHeaders].sort()).toEqual([
      'authorization',
      'content-type',
    ]);
    expect(cors().MaxAge).toBe(86400);
  });

  test('credentials are not allowed', () => {
    expect(cors().AllowCredentials).not.toBe(true);
  });
});

describe('routes and authorization', () => {
  test('GET /me uses a JWT authorizer for the pool and app client', () => {
    const route = routeFor('GET /me');
    expect(route?.[1].Properties.AuthorizationType).toBe('JWT');
    const authorizerId = route?.[1].Properties.AuthorizerId as {
      Ref: string;
    };
    const authorizer = all('AWS::ApiGatewayV2::Authorizer').find(
      ([id]) => id === authorizerId?.Ref,
    )?.[1];
    expect(authorizer?.Properties.AuthorizerType).toBe('JWT');
    expect(authorizer?.Properties.ApiId).toEqual({ Ref: apiId });
    expect(authorizer?.Properties.IdentitySource).toEqual([
      '$request.header.Authorization',
    ]);
    const jwt = authorizer?.Properties.JwtConfiguration;
    expect(jwt.Audience).toEqual([{ Ref: clientId }]);
    expect(jwt.Issuer).toEqual({
      'Fn::Join': [
        '',
        [
          'https://cognito-idp.',
          { Ref: 'AWS::Region' },
          '.amazonaws.com/',
          { Ref: poolId },
        ],
      ],
    });
  });

  test.each([
    'POST /trades',
    'GET /trades/{id}',
    'GET /trades',
    'PATCH /trades/{id}',
    'DELETE /trades/{id}',
    'GET /symbols',
    'PUT /symbols/{root}',
    'DELETE /symbols/{root}',
    'GET /tags',
    'POST /tags',
    'PATCH /tags/{id}',
    'DELETE /tags/{id}',
  ])('%s uses the same JWT authorizer as GET /me', (key) => {
    const props = routeFor(key)?.[1].Properties;
    expect(props?.AuthorizationType).toBe('JWT');
    expect(props?.AuthorizerId).toEqual(
      routeFor('GET /me')?.[1].Properties.AuthorizerId,
    );
  });

  test('GET /health is public', () => {
    const props = routeFor('GET /health')?.[1].Properties;
    expect(props?.AuthorizationType).toBe('NONE');
    expect(props?.AuthorizerId).toBeUndefined();
  });
});

describe('$default stage', () => {
  test('auto-deploys with throttling', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      ApiId: { Ref: apiId },
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: {
        ThrottlingRateLimit: 10,
        ThrottlingBurstLimit: 20,
      },
    });
  });
});

describe('Lambda functions', () => {
  test('there are exactly fourteen handler functions', () => {
    expect(functions).toHaveLength(14);
  });

  test('all are arm64 on Node.js 22.x', () => {
    for (const [, f] of functions) {
      expect(f.Properties.Architectures).toEqual(['arm64']);
      expect(f.Properties.Runtime).toBe('nodejs22.x');
    }
  });

  test('all roles have basic execution and no inline role policies', () => {
    const roleIds = functions.map(([id]) =>
      roleIdOf(id.replace(/^Api/, '').replace(/Function[0-9A-F]{8}$/, '')),
    );
    expect(new Set(roleIds).size).toBe(14);
    for (const roleId of roleIds) {
      const role = template.toJSON().Resources[roleId];
      expect(role.Properties.Policies).toBeUndefined();
      expect(role.Properties.ManagedPolicyArns).toHaveLength(1);
      expect(JSON.stringify(role.Properties.ManagedPolicyArns)).toContain(
        'service-role/AWSLambdaBasicExecutionRole',
      );
    }
  });

  test('health and me have no policies at all', () => {
    expect(statementsOf('Health')).toEqual([]);
    expect(statementsOf('Me')).toEqual([]);
  });

  test('CreateTrade can only PutItem on the table', () => {
    expect(statementsOf('CreateTrade')).toEqual([
      { Action: 'dynamodb:PutItem', Effect: 'Allow', Resource: tableArn },
    ]);
  });

  test('GetTrade can only GetItem on the table', () => {
    expect(statementsOf('GetTrade')).toEqual([
      { Action: 'dynamodb:GetItem', Effect: 'Allow', Resource: tableArn },
    ]);
  });

  test('UpdateTrade can only GetItem and PutItem on the table', () => {
    expect(statementsOf('UpdateTrade')).toEqual([
      {
        Action: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        Effect: 'Allow',
        Resource: tableArn,
      },
    ]);
  });

  test('DeleteTrade can only DeleteItem on the table', () => {
    expect(statementsOf('DeleteTrade')).toEqual([
      { Action: 'dynamodb:DeleteItem', Effect: 'Allow', Resource: tableArn },
    ]);
  });

  test('ListTrades can only Query the byOpenedAt index', () => {
    expect(statementsOf('ListTrades')).toEqual([
      {
        Action: 'dynamodb:Query',
        Effect: 'Allow',
        Resource: { 'Fn::Join': ['', [tableArn, '/index/byOpenedAt']] },
      },
    ]);
  });

  test('ListSymbols can only Query the symbols table', () => {
    expect(statementsOf('ListSymbols')).toEqual([
      { Action: 'dynamodb:Query', Effect: 'Allow', Resource: symbolsArn },
    ]);
  });

  test('PutSymbol can only PutItem on the symbols table', () => {
    expect(statementsOf('PutSymbol')).toEqual([
      { Action: 'dynamodb:PutItem', Effect: 'Allow', Resource: symbolsArn },
    ]);
  });

  test('DeleteSymbol can only DeleteItem on the symbols table', () => {
    expect(statementsOf('DeleteSymbol')).toEqual([
      { Action: 'dynamodb:DeleteItem', Effect: 'Allow', Resource: symbolsArn },
    ]);
  });

  test('symbol roles never reference the trades table', () => {
    for (const name of ['ListSymbols', 'PutSymbol', 'DeleteSymbol']) {
      expect(JSON.stringify(statementsOf(name))).not.toContain(tableId);
    }
  });

  test('symbols table has pk/sk keys, on-demand billing and no indexes', () => {
    expect(symbolsTable.Properties.KeySchema).toEqual([
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ]);
    expect(symbolsTable.Properties.BillingMode).toBe('PAY_PER_REQUEST');
    expect(symbolsTable.Properties.LocalSecondaryIndexes).toBeUndefined();
    expect(symbolsTable.Properties.GlobalSecondaryIndexes).toBeUndefined();
    expect(
      all('AWS::DynamoDB::GlobalTable')
        .map(([id]) => id.replace(/[0-9A-F]{8}$/, ''))
        .sort(),
    ).toEqual(['SymbolsTable', 'TagsTable', 'TradesTable']);
  });

  test('symbols table has the same removal policy as the trades table', () => {
    const resources = template.toJSON().Resources;
    const policy = (id: string) => ({
      deletion: resources[id].DeletionPolicy,
      replace: resources[id].UpdateReplacePolicy,
    });
    expect(policy(symbolsTableId)).toEqual(policy(tableId));
  });

  test('symbols table has no explicit table name', () => {
    expect(symbolsTable.Properties.TableName).toBeUndefined();
  });

  test('each symbol route targets its own function', () => {
    const resources = template.toJSON().Resources;
    const targetFunction = (key: string) => {
      const target = JSON.stringify(routeFor(key)?.[1].Properties.Target).match(
        /"Ref":"([A-Za-z0-9]+)"/,
      )?.[1] as string;
      const integration = resources[target] as Resource;
      return JSON.stringify(integration.Properties.IntegrationUri);
    };
    const expected: [string, string][] = [
      ['GET /symbols', 'ListSymbols'],
      ['PUT /symbols/{root}', 'PutSymbol'],
      ['DELETE /symbols/{root}', 'DeleteSymbol'],
    ];
    for (const [key, name] of expected) {
      expect(targetFunction(key)).toContain(`Api${name}Function`);
    }
  });

  test('symbol routes pass the root path parameter to their own function', () => {
    for (const key of ['PUT /symbols/{root}', 'DELETE /symbols/{root}']) {
      expect(routeFor(key)?.[1].Properties.RouteKey).toContain('{root}');
    }
  });

  test('symbol functions get TABLE_NAME referencing the symbols table', () => {
    for (const name of ['ListSymbols', 'PutSymbol', 'DeleteSymbol']) {
      expect(functionNamed(name)[1].Properties.Environment.Variables).toEqual({
        TABLE_NAME: { Ref: symbolsTableId },
      });
    }
  });

  test('ListTags can only Query the tags table', () => {
    expect(statementsOf('ListTags')).toEqual([
      { Action: 'dynamodb:Query', Effect: 'Allow', Resource: tagsArn },
    ]);
  });

  test('CreateTag can only PutItem on the tags table', () => {
    expect(statementsOf('CreateTag')).toEqual([
      { Action: 'dynamodb:PutItem', Effect: 'Allow', Resource: tagsArn },
    ]);
  });

  test('RenameTag can only GetItem, PutItem and DeleteItem on the tags table', () => {
    expect(statementsOf('RenameTag')).toEqual([
      {
        Action: ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem'],
        Effect: 'Allow',
        Resource: tagsArn,
      },
    ]);
  });

  test('DeleteTag can only GetItem and DeleteItem on the tags table', () => {
    expect(statementsOf('DeleteTag')).toEqual([
      {
        Action: ['dynamodb:DeleteItem', 'dynamodb:GetItem'],
        Effect: 'Allow',
        Resource: tagsArn,
      },
    ]);
  });

  test('tag roles never reference the trades or symbols tables', () => {
    for (const name of ['ListTags', 'CreateTag', 'RenameTag', 'DeleteTag']) {
      const json = JSON.stringify(statementsOf(name));
      expect(json).not.toContain(tableId);
      expect(json).not.toContain(symbolsTableId);
    }
  });

  test('no trade or symbol role references the tags table', () => {
    for (const name of [
      'Health',
      'Me',
      'CreateTrade',
      'GetTrade',
      'ListTrades',
      'UpdateTrade',
      'DeleteTrade',
      'ListSymbols',
      'PutSymbol',
      'DeleteSymbol',
    ]) {
      expect(JSON.stringify(statementsOf(name))).not.toContain(tagsTableId);
    }
  });

  test('tags table has pk/sk keys, on-demand billing and no indexes', () => {
    expect(tagsTable.Properties.KeySchema).toEqual([
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ]);
    expect(tagsTable.Properties.AttributeDefinitions).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ]);
    expect(tagsTable.Properties.BillingMode).toBe('PAY_PER_REQUEST');
    expect(tagsTable.Properties.LocalSecondaryIndexes).toBeUndefined();
    expect(tagsTable.Properties.GlobalSecondaryIndexes).toBeUndefined();
    expect(tagsTable.Properties.TableName).toBeUndefined();
  });

  test('tags table has the same removal policy as the trades table', () => {
    const resources = template.toJSON().Resources;
    const policy = (id: string) => ({
      deletion: resources[id].DeletionPolicy,
      replace: resources[id].UpdateReplacePolicy,
    });
    expect(policy(tagsTableId)).toEqual(policy(tableId));
  });

  test('each tag route targets its own function', () => {
    const resources = template.toJSON().Resources;
    const targetFunction = (key: string) => {
      const target = JSON.stringify(routeFor(key)?.[1].Properties.Target).match(
        /"Ref":"([A-Za-z0-9]+)"/,
      )?.[1] as string;
      const integration = resources[target] as Resource;
      return JSON.stringify(integration.Properties.IntegrationUri);
    };
    const expected: [string, string][] = [
      ['GET /tags', 'ListTags'],
      ['POST /tags', 'CreateTag'],
      ['PATCH /tags/{id}', 'RenameTag'],
      ['DELETE /tags/{id}', 'DeleteTag'],
    ];
    for (const [key, name] of expected) {
      expect(targetFunction(key)).toContain(`Api${name}Function`);
    }
  });

  test('tag functions get TABLE_NAME referencing the tags table', () => {
    for (const name of ['ListTags', 'CreateTag', 'RenameTag', 'DeleteTag']) {
      expect(functionNamed(name)[1].Properties.Environment.Variables).toEqual({
        TABLE_NAME: { Ref: tagsTableId },
      });
    }
  });

  test('trade functions get TABLE_NAME referencing the table', () => {
    for (const name of [
      'CreateTrade',
      'GetTrade',
      'ListTrades',
      'UpdateTrade',
      'DeleteTrade',
    ]) {
      expect(functionNamed(name)[1].Properties.Environment.Variables).toEqual({
        TABLE_NAME: { Ref: tableId },
      });
    }
    for (const name of ['Health', 'Me']) {
      expect(functionNamed(name)[1].Properties.Environment).toBeUndefined();
    }
  });

  test('each function logs to its own explicit 30-day log group', () => {
    const groups = all('AWS::Logs::LogGroup').filter(([id]) =>
      id.startsWith('Api'),
    );
    expect(groups).toHaveLength(14);
    for (const [, g] of groups) {
      expect(g.Properties.RetentionInDays).toBe(30);
    }
    const referenced = functions.map(
      ([, f]) => f.Properties.LoggingConfig?.LogGroup,
    );
    expect(referenced).toHaveLength(14);
    expect(referenced).toEqual(
      expect.arrayContaining(groups.map(([id]) => ({ Ref: id }))),
    );
    // No log-retention custom resource alongside them.
    expect(all('Custom::LogRetention')).toHaveLength(0);
  });

  // Bundling is skipped in tests, so the CJS output format itself was checked
  // by hand in cdk.out (module.exports exposes `handler`).
  test('all use the index.handler entry point', () => {
    for (const [, f] of functions) {
      expect(f.Properties.Handler).toBe('index.handler');
    }
  });
});

describe('config.json and outputs', () => {
  test('config.json has apiUrl referencing the HTTP API', () => {
    const [, deployment] = first('Custom::CDKBucketDeployment');
    const markers = (
      deployment.Properties.SourceMarkers as Record<string, unknown>[]
    ).find((m) => Object.keys(m).length > 0)!;
    const apiRefs = Object.values(markers).filter((v) =>
      JSON.stringify(v).includes(`"${apiId}"`),
    );
    expect(apiRefs).toHaveLength(1);
    expect(apiRefs[0]).toEqual({ 'Fn::GetAtt': [apiId, 'ApiEndpoint'] });
  });

  test('ApiUrl output exists', () => {
    const outputs = template.toJSON().Outputs as Record<
      string,
      { Value: unknown }
    >;
    expect(outputs.ApiUrl).toBeDefined();
    expect(outputs.ApiUrl!.Value).toEqual({
      'Fn::GetAtt': [apiId, 'ApiEndpoint'],
    });
  });
});
