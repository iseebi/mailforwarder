import { DeliveryMode } from "./models";

const parseDeliveryMode = (value: string | undefined): DeliveryMode => {
  switch (value) {
    case undefined:
    case "":
    case DeliveryMode.Post:
      return DeliveryMode.Post;
    case DeliveryMode.Queue:
    case DeliveryMode.Both:
      return value;
    default:
      throw new Error(`Unknown DELIVERY_MODE: ${value}`);
  }
};

const constants = {
  tables: {
    forwardingTableName: process.env.DDB_FORWARDING_TABLE_NAME || "",
    mappingTableName: process.env.DDB_MAPPING_TABLE_NAME || "",
    accountsTableName: process.env.DDB_ACCOUNTS_TABLE_NAME || "",
    dropConfigsTableName: process.env.DDB_DROP_CONFIGS_TABLE_NAME || "",
  },
  queue: {
    forwardingQueueUrl: process.env.SQS_FORWARDING_QUEUE_URL || "",
    deliveryQueueUrl: process.env.SQS_DELIVERY_QUEUE_URL || "",
  },
  delivery: {
    mode: parseDeliveryMode(process.env.DELIVERY_MODE),
    url: process.env.MAIL_RECEIVER_URL || "",
    authorization: process.env.MAIL_RECEIVER_AUTH || "",
    authorizationHeader: process.env.MAIL_RECEIVER_AUTH_HEADER || "",
    googleAuthorizationEnabled: Boolean(process.env.MAIL_RECEIVER_GOOGLE_AUTHORIZATION_ENABLED),
  },
  receiveBucketName: process.env.RECEIVE_BUCKET_NAME || "",
};

export default constants;
